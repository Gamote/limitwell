import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Duplex, PassThrough, pipeline, Readable } from "node:stream";
import { pipeline as joined } from "node:stream/promises";
import { ReadableStream } from "node:stream/web";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createGzip } from "node:zlib";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { concurrency, failures, rate } from "limitwell";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fastifyLimiter } from "../src/index.ts";
import { MINUTE, moveTimeByHand, pass, SECOND, settle, until } from "./moved-time.ts";
import {
  byAddress,
  type Connection,
  describeEachConnection,
  describeEachFastify,
  me,
  Protocol,
  TestApp,
  watchLimits,
} from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

/** What a handler answers with, whose every step is work, such as a query for each page of an export. */
interface Streaming {
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly step: Work["run"];
  /** Of the request, which stops a step. */
  readonly signal: AbortSignal;
}
type Stream = (streaming: Streaming) => unknown;

async function* rows({ step }: Streaming) {
  yield "head\n";
  yield await step();
  yield await step();
}

async function* lateRows({ step }: Streaming) {
  yield `head\n${await step()}`;
  yield await step();
}

/** Ends with an error when the signal fires, as a query does that was given it. */
async function* stoppableRows({ step, signal }: Streaming) {
  yield "head\n";
  const stopped = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  yield await Promise.race([step(), stopped]);
}

const zip = (text: string) => createGzip().end(text);

const nothing = () => undefined;

interface Attempt {
  /** Does the route name the limit itself? Otherwise it holds for all routes. */
  readonly named: boolean;
  readonly leaves: boolean;
  /** Adds what stands before the limiter. */
  readonly above?: (app: FastifyInstance) => unknown;
  readonly prepare?: (app: FastifyInstance, check: Work) => unknown;
  readonly handler: (reply: FastifyReply, check: Work) => Promise<unknown>;
}

function takeOver({ reply }: Streaming) {
  reply.hijack();
  reply.raw.writeHead(200);
  return reply.raw;
}

/** The end of the work behind these is seen, whenever it comes. */
const SEEN: Readonly<Record<string, Stream>> = {
  "a stream made from a generator": (s) => Readable.from(rows(s)),
  "a stream made from a generator that has given nothing yet": (s) => Readable.from(lateRows(s)),
  "one that the handler sends and awaits": async (s) => {
    await s.reply.send(Readable.from(rows(s)));
  },
  "two streams joined with `pipeline`": (s) =>
    pipeline(Readable.from(rows(s)), new PassThrough(), nothing),
  "three streams joined with `pipeline`": (s) =>
    pipeline(Readable.from(rows(s)), new PassThrough(), new PassThrough(), nothing),
  "a generator that the handler joins with `pipeline`, and awaits": async (s) => {
    const out = new PassThrough();
    s.reply.send(out);
    await joined(rows(s), out).catch(nothing);
    return s.reply;
  },
  "one that the handler joins with `pipeline`, and awaits without returning the reply": async (
    s,
  ) => {
    const out = new PassThrough();
    s.reply.send(out);
    await joined(rows(s), out).catch(nothing);
  },
  "a web stream that waits for its source, made a Node stream": (s) =>
    Readable.fromWeb(ReadableStream.from(rows(s))),
  "an answer that was taken over, with `pipeline`": (s) =>
    void pipeline(Readable.from(rows(s)), takeOver(s), nothing),
};

/** Nobody can see how the work behind these ends. */
const HIDDEN: Readonly<Record<string, Stream>> = {
  "a stream that another one was piped into": (s) => Readable.from(rows(s)).pipe(new PassThrough()),
  "a stream that another one is piped into after it was sent": (s) => {
    const out = new PassThrough();
    s.reply.send(out);
    Readable.from(rows(s)).pipe(out);
  },
  "a stream that a generator is joined with": (s) => pipeline(rows(s), new PassThrough(), nothing),
  "an answer that was taken over, with `pipe`": (s) =>
    void Readable.from(rows(s)).pipe(takeOver(s)),
  "a stream of an older package, which never tells that it has closed": ({ step }) => {
    const old = new Readable({ read: nothing, emitClose: false });
    Object.defineProperty(old, "closed", { value: undefined });
    old.push("head\n");
    const read = async () => {
      for (let page = 0; page < 2; page++) old.push(await step());
      old.push(null);
    };
    void read();
    return old;
  },
  "a web stream": (s) => Readable.toWeb(Readable.from(rows(s))),
  "a `Response`": (s) => new Response(Readable.toWeb(Readable.from(rows(s)))),
};

/** The work behind these ends when the caller leaves. */
const ENDS_AT_ONCE: Readonly<Record<string, Stream>> = {
  "a web stream whose source stops at the signal": (s) =>
    Readable.toWeb(Readable.from(stoppableRows(s))),
  "a `Response` whose source stops at the signal": (s) =>
    new Response(Readable.toWeb(Readable.from(stoppableRows(s)))),
  "a stream piped into another one, whose source stops at the signal": (s) =>
    Readable.from(stoppableRows(s)).on("error", nothing).pipe(new PassThrough()),
  "events that something else hands to a stream": ({ step }) => {
    void step();
    const events = new Readable({ read: nothing });
    events.push("head\n");
    return events;
  },
  "events written into a stream that is ended when the caller leaves": ({ step, request }) => {
    void step();
    const events = new PassThrough();
    events.write("head\n");
    request.raw.once("close", () => events.end());
    return events;
  },
};

/** The work behind these begins before anybody reads them. */
const BEGUN_UNREAD: Readonly<Record<string, Stream>> = {
  ...Object.fromEntries(
    Object.entries({ ...SEEN, ...HIDDEN }).filter(([name]) =>
      [
        "two streams joined with `pipeline`",
        "a stream that another one was piped into",
        "a stream that a generator is joined with",
        "a web stream",
        "a `Response`",
      ].includes(name),
    ),
  ),
  "a stream that something else hands its content to": ({ step }) => {
    void step();
    const events = new Readable({ read: nothing });
    events.push("head\n");
    return events;
  },
  "a stream that is also written into, such as the one of a program": ({ step }) => {
    void step();
    return new Duplex({ read: nothing, write: nothing });
  },
};

/** What an app adds around the limiter. */
interface Around {
  readonly above?: (app: FastifyInstance) => unknown;
  readonly below?: (app: FastifyInstance) => unknown;
}

const failInOnSend = (app: FastifyInstance) =>
  app.addHook("onSend", async () => {
    throw new Error("the hook fails");
  });

describeEachConnection("the place of a stream, over $protocol with $version", (connection) => {
  async function start(
    stream: Stream,
    method: "GET" | "HEAD" = "GET",
    { above, below }: Around = {},
  ) {
    const watched = watchLimits({ open: concurrency(2) });
    const left = async () => (await watched.limits.inspect({ open: me })).open?.left;
    const limiter = fastifyLimiter(watched.limits);
    const app = new TestApp(connection);
    above?.(app.app);
    await app.app.register(limiter, { open: byAddress });
    below?.(app.app);
    const work = new Work();
    app.app.get("/", (request, reply) =>
      stream({
        request,
        reply,
        step: work.run,
        signal: limiter.held(request)?.signal as AbortSignal,
      }),
    );
    await app.listen();
    const sent = await app.send("/", { method });
    await until(() => work.open === 1);
    return { ...watched, left, work, sent };
  }

  it.each(Object.entries(SEEN))(
    "is held for %s until the step has ended that its caller left in",
    async (_name, stream) => {
      const { left, work, sent, codes } = await start(stream);
      await sent.leave();
      await pass(5 * MINUTE);
      expect(await left()).toBe(1);
      work.end();
      await until(async () => (await left()) === 2);
      expect(work.begun).toBe(1);
      expect(codes()).toEqual([]);
    },
  );

  it.each(Object.entries(HIDDEN))(
    "is held for %s for 30 seconds after its caller left, with a notice",
    async (_name, stream) => {
      const { left, work, sent, notices } = await start(stream);
      await sent.answer;
      await sent.leave();
      await pass(29 * SECOND);
      expect(await left()).toBe(1);
      expect(notices).toEqual([]);
      await pass(2 * SECOND);
      expect(await left()).toBe(2);
      expect(notices).toMatchObject([
        { code: "WORK_END_NOT_SEEN", message: expect.stringContaining("Readable.from(rows())") },
      ]);
      work.end();
    },
  );

  it.each(Object.entries(ENDS_AT_ONCE))(
    "is given back for %s as soon as its caller left",
    async (_name, stream) => {
      const { left, work, sent, codes } = await start(stream);
      await sent.answer;
      await sent.leave();
      await until(async () => (await left()) === 2);
      expect(codes()).toEqual([]);
      work.end();
    },
  );

  it.each(Object.entries({ ...SEEN, ...HIDDEN }))(
    "is given back for %s when the answer is out",
    async (_name, stream) => {
      const { left, work, sent, codes } = await start(stream);
      const answer = sent.read();
      work.end();
      await until(() => work.begun === 2);
      expect(await left()).toBe(1);
      work.end();
      expect((await answer).body).toBe("head\ndonedone");
      await until(async () => (await left()) === 2);
      expect(codes()).toEqual([]);
    },
  );

  it("is held while Fastify reads a stream for nobody, as for HEAD", async () => {
    const { left, work, sent, codes } = await start((s) => Readable.from(rows(s)), "HEAD");
    expect((await sent.read()).status).toBe(200);
    await pass(5 * MINUTE);
    expect(await left()).toBe(1);
    work.end();
    await until(() => work.begun === 2);
    expect(await left()).toBe(1);
    work.end();
    await until(async () => (await left()) === 2);
    expect(codes()).toEqual([]);
  });

  it.each([
    { what: "a web stream", stream: HIDDEN["a web stream"] },
    { what: "a `Response`", stream: HIDDEN["a `Response`"] },
  ])(
    "is held for $what for 30 seconds when Fastify drops it, as for HEAD",
    async ({ stream = nothing }) => {
      const { left, work, sent, codes } = await start(stream, "HEAD");
      await sent.read();
      await pass(29 * SECOND);
      expect(await left()).toBe(1);
      await pass(2 * SECOND);
      expect(await left()).toBe(2);
      expect(codes()).toEqual(["WORK_END_NOT_SEEN"]);
      work.end();
    },
  );

  it.each(
    Object.entries(BEGUN_UNREAD).flatMap(([name, stream]) => [
      { name, stream, where: "above", around: { above: failInOnSend } },
      { name, stream, where: "below", around: { below: failInOnSend } },
    ]),
  )(
    "is held for $name for 30 seconds when a hook $where the limiter fails and it is never sent, with a notice",
    async ({ stream, around }) => {
      const { left, work, sent, notices } = await start(stream, "GET", around);
      expect((await sent.read()).status).toBe(500);
      await pass(29 * SECOND);
      expect(await left()).toBe(1);
      await pass(2 * SECOND);
      expect(await left()).toBe(2);
      expect(notices).toMatchObject([
        { code: "WORK_END_NOT_SEEN", message: expect.stringContaining("payload.destroy()") },
      ]);
      work.end();
    },
  );

  it.each([
    { where: "above", place: "above" },
    { where: "below", place: "below" },
  ] as const)(
    "is given back at once when a hook $where the limiter replaces a stream that nobody has read",
    async ({ place }) => {
      const { limits, codes } = watchLimits({ open: concurrency(2) });
      const app = new TestApp(connection);
      const replace = () =>
        app.app.addHook("onSend", async (_request, reply) => {
          reply.code(304);
          return "";
        });
      if (place === "above") replace();
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      if (place === "below") replace();
      app.app.get("/", async () => Readable.from(["some ", "text"]));
      await app.listen();
      expect((await app.ask("/")).status).toBe(304);
      await until(async () => (await limits.inspect({ open: me })).open?.left === 2);
      expect(codes()).toEqual([]);
    },
  );

  it("is held for a stream that a hook has begun to read before it fails", async () => {
    const { left, work, sent, codes } = await start((s) => Readable.from(rows(s)), "GET", {
      below: (app) =>
        app.addHook("onSend", async (_request, _reply, payload) => {
          if (!(payload instanceof Readable)) return payload;
          payload.read();
          await settle();
          expect(payload.read()).toBe("head\n");
          throw new Error("the hook fails");
        }),
    });
    expect((await sent.read()).status).toBe(500);
    await pass(29 * SECOND);
    expect(await left()).toBe(1);
    await pass(2 * SECOND);
    expect(await left()).toBe(2);
    expect(codes()).toEqual(["WORK_END_NOT_SEEN"]);
    work.end();
  });

  it("is held for a stream that is never sent until everything was written into it", async () => {
    const { left, work, sent, codes } = await start(
      (s) => pipeline(rows(s), new PassThrough(), nothing),
      "GET",
      { below: failInOnSend },
    );
    expect((await sent.read()).status).toBe(500);
    work.end();
    await until(() => work.begun === 2);
    expect(await left()).toBe(1);
    work.end();
    await until(async () => (await left()) === 2);
    expect(codes()).toEqual([]);
  });

  it("is held until the step has ended when a hook closes the stream before it fails", async () => {
    const { left, work, sent, codes } = await start(
      (s) => pipeline(Readable.from(rows(s)), new PassThrough(), nothing),
      "GET",
      {
        below: (app) =>
          app.addHook("onSend", async (_request, _reply, payload) => {
            // The first step has begun by then.
            await settle();
            if (payload instanceof Readable) payload.destroy();
            throw new Error("the hook fails");
          }),
      },
    );
    expect((await sent.read()).status).toBe(500);
    await pass(5 * MINUTE);
    expect(await left()).toBe(1);
    work.end();
    await until(async () => (await left()) === 2);
    expect(codes()).toEqual([]);
  });

  it("is held for 30 seconds when a hook reads a stream into another one that nobody reads", async () => {
    async function* endless({ step }: Streaming) {
      void step();
      while (true) yield "x".repeat(10_000);
    }
    const { left, work, sent, codes } = await start((s) => Readable.from(endless(s)), "GET", {
      above: (app) =>
        app.addHook("onSend", async (_request, _reply, payload) =>
          (payload as Readable).pipe(new PassThrough()),
        ),
      below: failInOnSend,
    });
    expect((await sent.read()).status).toBe(500);
    await pass(29 * SECOND);
    expect(await left()).toBe(1);
    await pass(2 * SECOND);
    expect(await left()).toBe(2);
    expect(codes()).toEqual(["WORK_END_NOT_SEEN"]);
    work.end();
  });

  it("is held for a web stream that a hook sends in place of the answer", async () => {
    const { left, work, sent, codes } = await start(({ step }) => step(), "GET", {
      below: (app) =>
        app.addHook("onSend", async (request, reply) => {
          const signal = new AbortController().signal;
          return Readable.toWeb(Readable.from(rows({ request, reply, step: work.run, signal })));
        }),
    });
    work.end();
    await sent.answer;
    await until(() => work.begun === 2);
    await sent.leave();
    await pass(29 * SECOND);
    expect(await left()).toBe(1);
    await pass(2 * SECOND);
    expect(await left()).toBe(2);
    expect(codes()).toEqual(["WORK_END_NOT_SEEN"]);
    work.end();
  });

  it("is given back at once when the stream breaks by itself", async () => {
    async function* broken({ step }: Streaming) {
      yield "head\n";
      await step();
      throw new Error("the query fails");
    }
    const { left, work, sent, codes } = await start((s) =>
      pipeline(broken(s), new PassThrough(), nothing),
    );
    await sent.answer;
    expect(await left()).toBe(1);
    work.end();
    await until(async () => (await left()) === 2);
    expect(codes()).toEqual([]);
  });

  it("is given back after `longestWork` when a stream never closes, with a notice", async () => {
    const { left, work, sent, codes } = await start(({ step }) => {
      const stuck = new Readable({ read: () => void step(), destroy: nothing });
      stuck.push("head\n");
      return stuck;
    });
    await sent.leave();
    await pass(14 * MINUTE);
    expect(await left()).toBe(1);
    await pass(16 * MINUTE);
    expect(await left()).toBe(2);
    expect(codes()).toEqual(["WORK_TOO_LONG"]);
    work.end();
  });
});

describeEachConnection(
  "a stream that many answers share, over $protocol with $version",
  (connection) => {
    it("is listened to once, and keeps nothing of them in memory after they are over", async () => {
      setFlagsFromString("--expose-gc");
      const collectGarbage: () => void = runInNewContext("gc");
      const { limits } = watchLimits({ open: concurrency(100) });
      const app = new TestApp(connection);
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      const camera = new Readable({ read: nothing }).setMaxListeners(0);
      const requests: WeakRef<FastifyRequest>[] = [];
      app.app.get("/", (request, reply) => {
        requests.push(new WeakRef(request));
        void reply.send(camera.pipe(new PassThrough()));
      });
      await app.listen();
      for (let viewer = 0; viewer < 20; viewer++) {
        const sent = await app.send("/");
        camera.push("a picture");
        await sent.answer;
        await sent.leave();
      }
      expect(camera.listenerCount("close")).toBe(1);
      await pass(31 * SECOND);
      expect((await limits.inspect({ open: me })).open?.left).toBe(100);
      await until(() => {
        collectGarbage();
        return requests.filter((one) => one.deref() !== undefined).length < 5;
      });
      camera.destroy();
    });
  },
);

describeEachConnection(
  "a web stream that a hook reads itself, over $protocol with $version",
  (connection) => {
    it("gives its place back when the answer is out", async () => {
      const { limits, codes } = watchLimits({ open: concurrency(2) });
      const app = new TestApp(connection);
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      app.app.addHook("onSend", async (_request, _reply, payload) => {
        let text = "";
        for await (const piece of payload as ReadableStream) text += piece;
        return text.toUpperCase();
      });
      app.app.get("/", async () => ReadableStream.from(["some ", "text"]));
      await app.listen();
      expect((await app.ask("/")).body).toBe("SOME TEXT");
      await until(async () => (await limits.inspect({ open: me })).open?.left === 2);
      expect(codes()).toEqual([]);
    });
  },
);

describeEachConnection(
  "an attempt that is judged by its answer, over $protocol with $version",
  (connection) => {
    /** The caller leaves in the middle of a web stream, on a route that any request passes as an attempt. */
    async function leaveStream(connection: Connection, hasOpen: boolean) {
      const watched = watchLimits({ open: concurrency(2), signIns: failures(5, { minutes: 15 }) });
      const app = new TestApp(connection);
      await app.app.register(
        fastifyLimiter(watched.limits, { failed: (_request, reply) => reply.statusCode === 401 }),
        { signIns: byAddress, ...(hasOpen ? { open: byAddress } : {}) },
      );
      const work = new Work();
      app.app.get("/", (request, reply) =>
        Readable.toWeb(
          Readable.from(
            rows({ request, reply, step: work.run, signal: new AbortController().signal }),
          ),
        ),
      );
      await app.listen();
      const sent = await app.send("/");
      await sent.answer;
      await until(() => work.open === 1);
      await sent.leave();
      const left = async () => (await watched.limits.inspect({ signIns: me })).signIns?.left;
      return { ...watched, work, left };
    }

    it("is no failure when its caller breaks the stream off", async () => {
      const { left, work } = await leaveStream(connection, true);
      await pass(31 * SECOND);
      expect(await left()).toBe(5);
      work.end();
    });

    it("is decided at once, since its status stands", async () => {
      const { left, work, codes } = await leaveStream(connection, false);
      await settle();
      expect(await left()).toBe(5);
      expect(codes()).toEqual([]);
      work.end();
    });

    /** One attempt whose caller may leave while a password is checked, and how many are left of five. */
    async function attempt({ named, leaves, above, prepare, handler }: Attempt) {
      const { limits } = watchLimits({
        signIns: failures(5, { minutes: 15 }),
        // Without it, an attempt is judged before an error handler runs, and some of these could never fail.
        open: concurrency(2),
      });
      let asked = 0;
      const limiter = fastifyLimiter(limits, {
        failed(_request, reply) {
          asked += 1;
          return reply.statusCode === 401;
        },
      });
      const app = new TestApp(connection);
      // For Fastify, a connection that has closed is a stream that broke.
      app.app.setErrorHandler<FastifyError>((error, _request, reply) => {
        void reply.code(error.statusCode ?? 503).send(error);
      });
      above?.(app.app);
      await app.app.register(limiter, {
        open: byAddress,
        ...(named ? {} : { signIns: byAddress }),
      });
      const check = new Work();
      await app.app.register(async (scope) => {
        await prepare?.(scope, check);
        scope.post("/", named ? limiter.route({ signIns: byAddress }) : {}, (_request, reply) =>
          handler(reply, check),
        );
      });
      await app.listen();
      const sent = await app.send("/", { method: "POST", body: { password: "" } });
      await until(() => check.open === 1);
      if (leaves) await sent.leave();
      await settle();
      check.end();
      await settle();
      await pass(31 * SECOND);
      // Asked earlier, it could be asked again when the answer changes, and an app that counts there would count twice.
      expect(asked).toBeLessThanOrEqual(1);
      return (await limits.inspect({ signIns: me })).signIns?.left;
    }

    it.each<Attempt & { what: string; left: number }>([
      {
        what: "a right one",
        named: true,
        leaves: true,
        left: 5,
        handler: async (reply, check) => {
          await check.run();
          return reply.send(zip("welcome"));
        },
      },
      {
        what: "one that fails for another reason, while a hook writes that down",
        named: true,
        leaves: true,
        left: 5,
        prepare: (app, check) => {
          app.addHook("onError", () => check.run());
          app.setErrorHandler((_error, _request, reply) => {
            void reply.code(500).send(zip("sorry"));
          });
        },
        handler: async () => {
          throw new Error("the mail server is down");
        },
      },
      {
        what: "a wrong one that an error handler refuses with a stream",
        named: false,
        leaves: true,
        left: 4,
        prepare: (app) => {
          app.setErrorHandler((_error, _request, reply) => {
            void reply.code(401).send(zip("no"));
          });
        },
        handler: async (_reply, check) => {
          await check.run();
          throw new Error("wrong password");
        },
      },
      {
        what: "a wrong one that throws behind its own answer",
        named: true,
        leaves: true,
        left: 4,
        handler: async (reply, check) => {
          await check.run();
          void reply.send(new PassThrough());
          throw new Error("wrong password");
        },
      },
      {
        what: "a wrong one that is refused behind its own answer",
        named: true,
        leaves: true,
        left: 4,
        handler: async (reply, check) => {
          await check.run();
          void reply.send(new PassThrough());
          await settle();
          return reply.send(Object.assign(new Error("wrong password"), { statusCode: 401 }));
        },
      },
      {
        what: "a wrong one that changes its status behind its own answer",
        named: false,
        leaves: true,
        left: 4,
        handler: async (reply, check) => {
          await check.run();
          const page = new PassThrough();
          void reply.send(page);
          await settle();
          void reply.code(401);
          page.end("no");
          return reply;
        },
      },
      {
        what: "a wrong one whose stream fails for a caller who stays",
        named: true,
        leaves: false,
        left: 4,
        prepare: (app) => {
          app.setErrorHandler((_error, _request, reply) => {
            void reply.code(401).send("no");
          });
        },
        handler: async (reply, check) => {
          await check.run();
          return reply.send(
            new Readable({ read: () => undefined }).destroy(new Error("wrong password")),
          );
        },
      },
      {
        what: "a wrong one that sets another status behind its reply",
        named: true,
        leaves: false,
        left: 4,
        handler: async (reply, check) => {
          await check.run();
          setImmediate(() => reply.code(401).send("no"));
          await reply;
          void reply.code(200);
        },
      },
      {
        what: "a wrong one that sets another status while its stream is on the way",
        named: true,
        leaves: false,
        left: 4,
        handler: async (reply, check) => {
          await check.run();
          const page = new PassThrough();
          void reply.code(401).send(page);
          page.write("n");
          await settle();
          void reply.code(200);
          page.end("o");
          return reply;
        },
      },
      {
        what: "a wrong one that is written on the raw answer, which gets another status then",
        named: true,
        leaves: false,
        left: 4,
        handler: async (reply, check) => {
          await check.run();
          reply.hijack();
          reply.raw.writeHead(401);
          reply.raw.statusCode = 200;
          reply.raw.end("no");
        },
      },
      {
        what: "a wrong one that writes a second head when all of its answer is out",
        named: true,
        leaves: false,
        left: 4,
        handler: async (reply, check) => {
          await check.run();
          const closes = once(reply.raw, "close");
          void reply.code(401).send("no");
          await closes;
          void reply.code(200);
          try {
            reply.raw.writeHead(200);
          } catch {
            // Over HTTP/1.1, Node refuses it. Over HTTP/2, nothing happens.
          }
        },
      },
      {
        what: "a wrong one, below a hook that holds the head back until the body comes",
        named: true,
        leaves: false,
        left: 4,
        above: (app) => {
          app.addHook("onRequest", async (_request, { raw }) => {
            const { writeHead, end } = raw;
            let held = 200;
            raw.writeHead = ((status: number) => {
              held = status;
              return raw;
            }) as typeof writeHead;
            raw.end = ((...all: Parameters<typeof end>) => {
              Reflect.apply(writeHead, raw, [held]);
              return Reflect.apply(end, raw, all);
            }) as typeof end;
          });
        },
        handler: async (reply, check) => {
          await check.run();
          reply.hijack();
          reply.raw.writeHead(401);
          reply.raw.end("no");
        },
      },
      {
        what: "a right one that sets another status behind its reply",
        named: true,
        leaves: false,
        left: 5,
        handler: async (reply, check) => {
          await check.run();
          setImmediate(() => reply.send("welcome"));
          await reply;
          void reply.code(401);
        },
      },
    ])("leaves $left of 5 after $what", async ({ left, ...given }) => {
      expect(await attempt(given)).toBe(left);
    });

    // An older Fastify answers a second time there, which fails where nobody can catch it.
    it.each(
      connection.answersTwice
        ? []
        : [
            { sent: 200, thrown: 401, left: 4 },
            { sent: 200, thrown: 500, left: 5 },
            { sent: 302, thrown: 401, left: 4 },
            { sent: 400, thrown: 401, left: 5 },
            { sent: 401, thrown: 500, left: 4 },
          ],
    )(
      "leaves $left of 5 when the first bytes went out with $sent and an error of $thrown breaks it off",
      async ({ sent, thrown, left }) => {
        const handler = async (reply: FastifyReply, check: Work) => {
          await check.run();
          const page = new PassThrough();
          void reply.code(sent).send(page);
          page.write("x");
          await settle();
          throw Object.assign(new Error("broken off"), { statusCode: thrown });
        };
        expect(await attempt({ named: true, leaves: false, handler })).toBe(left);
      },
    );

    it("is judged by the app's answer, beside other limits and while an error handler is still at work", async () => {
      const slow = new Work();
      const seen: number[] = [];
      const left = await attempt({
        named: true,
        leaves: true,
        prepare: async (app) => {
          const { limits } = watchLimits({ others: failures(5, { minutes: 15 }) });
          await app.register(fastifyLimiter(limits, { failed: () => false }), {
            others: byAddress,
          });
          app.setErrorHandler((_error, _request, reply) => {
            void reply.code(401).send("signed out");
          });
          app.addHook("onSend", async (_request, reply, payload) => {
            if (reply.statusCode !== 401) return payload;
            await slow.run();
            seen.push(reply.statusCode);
            return payload;
          });
        },
        handler: async (reply, check) => {
          await check.run();
          return reply.send(zip("welcome"));
        },
      });
      expect(left).toBe(5);
      slow.end();
      await settle();
      // The error handler still finds the status that it has set. Over HTTP/2 nobody asks it.
      const statuses = connection.protocol === Protocol.HTTP_1 ? [401] : [];
      expect([...new Set(seen)]).toEqual(statuses);
    });
  },
);

describeEachConnection(
  "a streamed answer that costs more with each piece, over $protocol with $version",
  (connection) => {
    it("costs whoever leaves in the middle what was made for them until its work ended", async () => {
      const { limits } = watchLimits({
        tokens: rate(100, { hours: 1 }, { counts: "tokens" }),
        open: concurrency(2),
      });
      const limiter = fastifyLimiter(limits);
      const app = new TestApp(connection);
      await app.app.register(limiter, { open: byAddress });
      const work = new Work();
      async function* pieces(request: FastifyRequest) {
        for (const tokens of [0, 10, 20, 30]) {
          limiter.held(request)?.setCost({ tokens });
          yield "a piece\n";
          await work.run();
        }
      }
      app.app.get("/", limiter.route({ tokens: byAddress }, { cost: { tokens: 50 } }), (request) =>
        Readable.from(pieces(request)),
      );
      await app.listen();
      const sent = await app.send("/");
      await sent.answer;
      await until(() => work.begun === 1);
      work.end();
      await until(() => work.begun === 2);
      await sent.leave();
      work.end();
      await pass(31 * SECOND);
      expect(await limits.inspect({ tokens: me, open: me })).toMatchObject({
        tokens: { left: 80 },
        open: { left: 2 },
      });
    });
  },
);

describeEachFastify("a stream of bytes, with $version", ({ fastify }) => {
  it("fills the buffer of a hook that brings its own", async () => {
    const app = fastify();
    await app.register(fastifyLimiter(watchLimits({ open: concurrency(1) }).limits), {
      open: byAddress,
    });
    const pieces: string[] = [];
    app.addHook("onSend", async (_request, _reply, payload) => {
      const reader = (payload as ReadableStream).getReader({ mode: "byob" });
      for (;;) {
        const { done, value } = await reader.read(new Uint8Array(4));
        if (done) return pieces.join("|");
        pieces.push(Buffer.from(value).toString());
      }
    });
    app.get("/", async () => {
      const start = (controller: ReadableByteStreamController) => {
        controller.enqueue(new TextEncoder().encode("0123456789"));
        controller.close();
      };
      return new ReadableStream({ type: "bytes", start });
    });
    expect((await app.inject("/")).body).toBe("0123|4567|89");
  });
});

describeEachFastify("a response from `fetch`, with $version", (version) => {
  let closed = 0;
  const upstream = createServer((_request, response) => {
    response.on("close", () => {
      closed += 1;
    });
    response.write("head\n");
  });
  beforeAll(
    () => new Promise<void>((resolve) => void upstream.listen(0, "127.0.0.1", () => resolve())),
  );
  afterAll(() => {
    upstream.closeAllConnections();
    upstream.close();
  });

  it("that a handler hands on gives its place back when the caller leaves", async () => {
    const { limits, codes } = watchLimits({ open: concurrency(2) });
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    const { port } = upstream.address() as AddressInfo;
    app.app.get("/", () => fetch(`http://127.0.0.1:${port}/`));
    await app.listen();
    const before = closed;
    const sent = await app.send("/");
    await sent.answer;
    await sent.leave();
    await until(() => closed === before + 1);
    await until(async () => (await limits.inspect({ open: me })).open?.left === 2);
    expect(codes()).toEqual([]);
  });
});
