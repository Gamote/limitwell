import { once } from "node:events";
import { readFile } from "node:fs";
import {
  type ClientHttp2Stream,
  constants,
  type Http2ServerRequest,
  type ServerHttp2Stream,
} from "node:http2";
import { connect } from "node:net";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { finished } from "node:stream/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { concurrency, type Duration, failures, type LimitsOptions, rate } from "limitwell";
import { expect, it, onTestFinished, vi } from "vitest";
import { fastifyLimiter } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, settle, until } from "./moved-time.ts";
import { SlowStore } from "./slow-store.ts";
import {
  type Asking,
  byAddress,
  describeEachConnection,
  describeEachFastify,
  me,
  Protocol,
  sendBodyOn,
  TestApp,
  watchLimits,
} from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

/** One request at a time for each caller. The next one is refused, or waits. */
function limitOpen(
  options?: { readonly overLimit: { readonly waitUpTo: { readonly seconds: number } } },
  longestWork: Duration = { seconds: 30 },
) {
  const watched = watchLimits({ open: concurrency(1, options) }, { longestWork });
  const left = async () => (await watched.limits.inspect({ open: me })).open?.left;
  return { ...watched, left };
}

/** One failed attempt for each address. */
function limitAttempts(options?: LimitsOptions) {
  const { limits } = watchLimits({ signIns: failures(1, { minutes: 15 }) }, options);
  const limiter = fastifyLimiter(limits, { failed: (_request, reply) => reply.statusCode === 401 });
  const left = async () => (await limits.inspect({ signIns: me })).signIns?.left;
  return { limiter, left };
}

describeEachFastify(
  "a caller who resets its stream just as the answer goes out, with $version",
  (version) => {
    it.each<{ way: string; answer: (reply: FastifyReply, work: Work) => unknown }>([
      { way: "returns a value", answer: async (_reply, work) => work.run() },
      {
        way: "returns the reply and sends later",
        answer: (reply, work) => {
          void work.run().then((text) => reply.send(text));
          return reply;
        },
      },
      {
        way: "sends a stream",
        answer: async (reply, work) => {
          await work.run();
          return reply.send(Readable.from(["x"]));
        },
      },
    ])("leaves nothing taken when the handler $way", async ({ answer }) => {
      const { limits, codes } = watchLimits({ open: concurrency(20) });
      const left = async () => (await limits.inspect({ open: me })).open?.left;
      const app = new TestApp({ ...version, protocol: Protocol.HTTP_2 });
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      const work = new Work();
      app.app.get("/", (_request, reply) => answer(reply, work));
      await app.listen();
      const all = await Promise.all(Array.from({ length: 20 }, () => app.send("/")));
      await until(() => work.open === 20);
      expect(await left()).toBe(0);
      for (const { body } of all) (body as ClientHttp2Stream).close(constants.NGHTTP2_NO_ERROR);
      work.end();
      await until(async () => (await left()) === 20);
      expect(codes()).toEqual([]);
    });
  },
);

describeEachFastify("a caller who closes only its sending half, with $version", (version) => {
  it.each([
    { server: "lets it read on", allows: true, isGone: false },
    { server: "closes the other half too, as Node does by itself", allows: false, isGone: true },
  ])("counts as gone: $isGone, when the server $server", async ({ allows, isGone }) => {
    const { limits, codes } = watchLimits({ open: concurrency(2) });
    const left = async () => (await limits.inspect({ open: me })).open?.left;
    const limiter = fastifyLimiter(limits);
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
    await app.app.register(limiter, { open: byAddress });
    const work = new Work();
    let signal: AbortSignal | undefined;
    app.app.get("/", async (request) => {
      signal = limiter.held(request)?.signal;
      await work.run();
      return "x";
    });
    await app.listen();
    Object.assign(app.app.server, { httpAllowHalfOpen: allows });
    const socket = connect({ port: app.port, host: "127.0.0.1", allowHalfOpen: true });
    let answer = "";
    socket.on("data", (data) => {
      answer += data;
    });
    socket.write("GET / HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n");
    await until(() => work.open === 1);
    const ended = once(socket, "end");
    socket.end();
    if (isGone) await until(() => signal?.aborted === true);
    else await settle();
    expect(signal?.aborted).toBe(isGone);
    expect(await left()).toBe(1);
    work.end();
    await ended;
    expect(answer.split("\r\n")[0]).toBe(isGone ? "" : "HTTP/1.1 200 OK");
    await until(async () => (await left()) === 2);
    expect(codes()).toEqual([]);
  });
});

describeEachFastify("the log about a caller who leaves, with $version", (version) => {
  function openLoggedApp() {
    const lines: { level: number; err?: { message: string; stack: string } }[] = [];
    const stream = { write: (line: string) => void lines.push(JSON.parse(line)) };
    const app = new TestApp(
      { ...version, protocol: Protocol.HTTP_1 },
      { logger: { level: "info", stream } },
    );
    return { app, lines };
  }

  it("has one line without a trace when a hook was running", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, { minutes: 1 }) });
    const { app, lines } = openLoggedApp();
    await app.app.register(fastifyLimiter(limits), { perCaller: byAddress });
    const hook = new Work();
    app.app.addHook("preHandler", async () => void (await hook.run()));
    app.app.get("/", async () => "x");
    await app.listen();
    const leaves = await app.send("/");
    await until(() => hook.open === 1);
    await leaves.leave();
    hook.end();
    await settle();
    expect(lines.filter(({ err }) => err !== undefined)).toMatchObject([
      {
        level: 30,
        err: {
          stack: "Error: Nobody waits for the answer any more, so the handler didn't run",
        },
      },
    ]);
  });

  it("has one without a trace for the reason of the signal, which is another one for each request", async () => {
    const { limits } = watchLimits({ open: concurrency(2) });
    const limiter = fastifyLimiter(limits);
    const { app, lines } = openLoggedApp();
    await app.app.register(limiter, { open: byAddress });
    const reasons: unknown[] = [];
    app.app.get("/", async (request) => {
      const { signal } = limiter.held(request) as { signal: AbortSignal };
      await once(signal, "abort");
      reasons.push(signal.reason);
      throw signal.reason;
    });
    await app.listen();
    for (const leaves of [await app.send("/"), await app.send("/")]) await leaves.leave();
    await until(() => reasons.length === 2);
    await settle();
    expect(reasons[0]).not.toBe(reasons[1]);
    const told = lines.filter(({ err }) => err?.message === "The caller left");
    expect(told.map(({ level, err }) => [level, err?.stack])).toEqual([
      [30, "Error: The caller left"],
      [30, "Error: The caller left"],
    ]);
  });
});

describeEachFastify("a caller who leaves in the middle of a body, with $version", (version) => {
  it("whose parser goes on with what has arrived: the handler never gets half of it, and no place stays taken", async () => {
    const { limits, left } = limitOpen();
    const limiter = fastifyLimiter(limits);
    const work = new Work();
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
    await app.app.register(limiter);
    app.app.addContentTypeParser("text/slow", (_request, body, done) => {
      body.on("error", () => undefined);
      body.once("close", () => done(null, "half"));
      body.resume();
    });
    app.app.post("/", limiter.route({ open: () => me }, { runWhenCallerLeft: true }), work.run);
    await app.listen();
    const leaves = await app.send("/", { method: "POST", type: "text/slow" });
    leaves.body.write("half");
    await settle();
    await leaves.leave();
    expect(work.begun).toBe(0);
    expect(await left()).toBe(1);
  });

  it("over HTTP/2, where half of a body ends like a whole one, on a route that runs all the same: its place stays as long as the handler works", async () => {
    const { limits, left } = limitOpen();
    const limiter = fastifyLimiter(limits);
    const work = new Work();
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_2 });
    await app.app.register(limiter);
    app.app.addContentTypeParser("text/slow", { parseAs: "string" }, async () => "half");
    app.app.post("/", limiter.route({ open: () => me }, { runWhenCallerLeft: true }), work.run);
    await app.listen();
    const leaves = await app.send("/", { method: "POST", type: "text/slow" });
    leaves.body.write("half");
    await settle();
    await leaves.leave();
    await until(() => work.open === 1);
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
  });

  it("over HTTP/2, that its handler hasn't begun to read: the signal tells, although the stream stays open until somebody reads it", async () => {
    const { limits, left } = limitOpen();
    const limiter = fastifyLimiter(limits);
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_2 });
    await app.app.register(limiter, { open: byAddress });
    app.app.addContentTypeParser("text/slow", (_request, body, done) => done(null, body.pause()));
    let signal: AbortSignal | undefined;
    app.app.post("/", async (request) => {
      signal = limiter.held(request)?.signal;
      await once(signal as AbortSignal, "abort");
    });
    await app.listen();
    const leaves = await app.send("/", { method: "POST", type: "text/slow" });
    leaves.body.write("half");
    await until(() => signal !== undefined);
    (leaves.body as ClientHttp2Stream).close(constants.NGHTTP2_NO_ERROR);
    await until(async () => (await left()) === 1);
  });

  it("over HTTP/2, after a HEAD that the app has read and answered on the stream itself: its place comes back", async () => {
    const { limits, left } = limitOpen();
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_2 });
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.head("/", async (request, reply) => {
      reply.hijack();
      const { stream } = request.raw as unknown as Http2ServerRequest;
      await once(stream.resume(), "end");
      stream.respond({ ":status": 200 }, { endStream: true });
    });
    await app.listen();
    await app.send("/", { method: "HEAD" });
    await until(async () => (await left()) === 1);
  });
});

describeEachConnection("a caller who leaves, over $protocol with $version", (connection) => {
  it("before the store has answered: no handler runs, nothing stays taken, and nothing was counted", async () => {
    const store = new SlowStore();
    const { limits } = watchLimits(
      { open: concurrency(200), perCaller: rate(200, { minutes: 1 }) },
      { store },
    );
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress, perCaller: byAddress });
    app.app.get("/", work.run);
    await app.listen();
    store.answersAfterMs = 50;
    const all = await Promise.all(Array.from({ length: 100 }, () => app.send("/")));
    await until(() => store.asked === 100);
    await Promise.all(all.map((sent) => sent.leave()));
    await pass(50);
    await settle();
    store.answersAfterMs = 0;
    expect(work.begun).toBe(0);
    expect(await limits.inspect({ open: me, perCaller: me })).toMatchObject({
      open: { left: 200 },
      perCaller: { left: 200 },
    });
  });

  it("while it waits for room: its handler never runs, and the next in the line gets the room", async () => {
    const { limits, left } = limitOpen({ overLimit: { waitUpTo: { seconds: 10 } } });
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    // Where an earlier hook took something, this one gives it back.
    let answers = 0;
    app.app.addHook("onSend", async () => {
      answers += 1;
    });
    app.app.get("/", work.run);
    await app.listen();
    const first = await app.send("/");
    await until(() => work.open === 1);
    const leaves = await app.send("/");
    const last = await app.send("/");
    await settle();
    await leaves.leave();
    await until(() => answers === 1);
    work.end();
    expect((await first.read()).status).toBe(200);
    await until(() => work.open === 1);
    work.end();
    expect((await last.read()).status).toBe(200);
    expect(work.begun).toBe(2);
    expect(await left()).toBe(1);
  });

  it.each<{
    hook: string;
    body?: object;
    add: (app: FastifyInstance, hook: () => Promise<void>) => void;
  }>([
    { hook: "of the app", add: (app, hook) => app.addHook("preHandler", hook) },
    {
      hook: "of the app, with a body that has arrived",
      body: { a: 1 },
      add: (app, hook) => app.addHook("preHandler", hook),
    },
    {
      hook: "that another plugin puts on the route",
      add: (app, hook) =>
        app.addHook("onRoute", (route) => {
          route.preHandler = [route.preHandler ?? [], hook].flat();
        }),
    },
  ])(
    "while a later hook runs, one $hook: it holds nothing any more, and its handler never runs",
    async ({ add, body }) => {
      const { limits, left } = limitOpen();
      const [hook, work] = [new Work(), new Work()];
      const app = new TestApp(connection);
      // Not by address: a connection that has closed has none, so a place taken too late would stand under another caller.
      await app.app.register(fastifyLimiter(limits), { open: () => me });
      add(app.app, async () => void (await hook.run()));
      let answers = 0;
      app.app.addHook("onSend", async () => {
        answers += 1;
      });
      app.app.route({ method: ["GET", "POST"], url: "/", handler: work.run });
      await app.listen();
      const leaves = await app.send("/", body === undefined ? {} : { method: "POST", body });
      await until(() => hook.open === 1);
      await leaves.leave();
      expect(await left()).toBe(1);
      hook.end();
      await settle();
      expect(await left()).toBe(1);
      expect(work.begun).toBe(0);
      expect(answers).toBe(1);
    },
  );

  it.each(["onRequest", "preParsing"] as const)(
    "while a hook runs at %s: no hook of a later kind begins",
    async (at) => {
      const { limits } = limitOpen();
      const slow = new Work();
      const app = new TestApp(connection);
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      const ran: string[] = [];
      for (const kind of ["onRequest", "preParsing", "preValidation", "preHandler"] as const)
        app.app.addHook(kind as "onRequest", async () => {
          ran.push(kind);
          if (kind === at) await slow.run();
        });
      app.app.post("/", async () => "x");
      await app.listen();
      const leaves = await app.send("/", { method: "POST", body: { a: 1 } });
      await until(() => slow.open === 1);
      await leaves.leave();
      slow.end();
      await settle();
      expect(ran.at(-1)).toBe(at);
    },
  );

  it.each(["onRequest", "preParsing"] as const)(
    "while a hook runs at %s, on a route that runs all the same: its body is lost, so an attempt gives its place back, and nothing after the hook begins",
    async (at) => {
      const { limiter, left } = limitAttempts();
      const [slow, work] = [new Work(), new Work()];
      const app = new TestApp(connection);
      await app.app.register(limiter);
      const ran: string[] = [];
      for (const kind of ["onRequest", "preParsing", "preValidation"] as const)
        app.app.addHook(kind as "onRequest", async () => {
          ran.push(kind);
          if (kind === at) await slow.run();
        });
      const errors: string[] = [];
      app.app.addHook(
        "onError",
        async (_request, _reply, error) => void errors.push(error.message),
      );
      app.app.post(
        "/",
        limiter.route({ signIns: byAddress }, { runWhenCallerLeft: true }),
        work.run,
      );
      await app.listen();
      const leaves = await app.send("/", { method: "POST", body: { a: 1 } });
      await until(() => slow.open === 1);
      await leaves.leave();
      expect(await left()).toBe(0);
      slow.end();
      await settle();
      expect(await left()).toBe(1);
      expect(ran.at(-1)).toBe(at);
      expect(work.begun).toBe(0);
      expect(errors).toEqual([
        "The caller left before all of its body was read, so the handler didn't run",
      ]);
    },
  );

  it("after a hook has read its body, on a route that runs all the same: the handler gets what the hook hands on", async () => {
    const { limiter, left } = limitAttempts();
    const slow = new Work();
    const app = new TestApp(connection);
    await app.app.register(limiter);
    app.app.addHook("preParsing", async (_request, _reply, body) => {
      const read = await text(body as Readable);
      await slow.run();
      return Readable.from([Buffer.from(read)]);
    });
    let given: unknown;
    const mark = limiter.route({ signIns: byAddress }, { runWhenCallerLeft: true });
    app.app.post("/", mark, async (request) => {
      given = request.body;
    });
    await app.listen();
    const leaves = await app.send("/", { method: "POST", body: { a: 1 } });
    await until(() => slow.open === 1);
    await leaves.leave();
    slow.end();
    await until(() => given !== undefined);
    expect(given).toEqual({ a: 1 });
    await until(async () => (await left()) === 1);
  });

  it("in the middle of an upload, while a hook checks its password: the attempt keeps its place until the hook is through", async () => {
    const { limiter, left } = limitAttempts();
    const check = new Work();
    const app = new TestApp(connection);
    await app.app.register(limiter);
    app.app.addContentTypeParser("application/octet-stream", (_request, body, done) => {
      done(null, body);
    });
    app.app.addHook("preHandler", async () => void (await check.run()));
    app.app.post("/", limiter.route({ signIns: byAddress }), async () => "stored");
    await app.listen();
    const leaves = await app.send("/", { method: "POST", type: "application/octet-stream" });
    leaves.body.write("half");
    await until(() => check.open === 1);
    await leaves.leave();
    expect(await left()).toBe(0);
    check.end();
    await until(async () => (await left()) === 1);
  });

  it("in the middle of its body, while a parser of the app waits for the end alone: observers hear at once that it is over", async () => {
    const ended: number[] = [];
    const { limiter } = limitAttempts({ observe: [{ ended: ({ heldMs }) => ended.push(heldMs) }] });
    const app = new TestApp(connection);
    await app.app.register(limiter);
    app.app.addContentTypeParser("text/slow", (_request, body, done) => {
      body.on("error", () => undefined);
      body.once("end", () => done(null));
      body.resume();
    });
    app.app.post(
      "/",
      limiter.route({ signIns: byAddress }, { runWhenCallerLeft: true }),
      async () => "x",
    );
    await app.listen();
    const leaves = await app.send("/", { method: "POST", type: "text/slow" });
    leaves.body.write("half");
    await settle();
    await pass(500);
    await leaves.leave();
    expect(ended).toEqual([500]);
  });

  it.each<{ handling: string; add: (app: FastifyInstance) => unknown }>([
    { handling: "of Fastify", add: () => undefined },
    {
      handling: "that treats every error like an address that leads nowhere",
      add: (app) => app.setErrorHandler((_error, _request, reply) => reply.callNotFound()),
    },
  ])(
    "while a hook runs, with the error handler $handling: what an earlier hook took is given back, and nothing is saved",
    async ({ add }) => {
      const { limits, left } = limitOpen();
      const [hook, work] = [new Work(), new Work()];
      const app = new TestApp(connection);
      await app.app.register(fastifyLimiter(limits), { open: () => me });
      add(app.app);
      // As `@fastify/postgres` does it with one transaction for each request.
      const client: string[] = [];
      const transaction = {
        preHandler: [async () => void client.push("taken"), async () => void (await hook.run())],
        onError: async () => void client.push("undone"),
        onSend: async () => void client.push("given back"),
      };
      app.app.get("/", transaction, work.run);
      await app.listen();
      const leaves = await app.send("/");
      await until(() => hook.open === 1);
      await leaves.leave();
      hook.end();
      await settle();
      expect(client).toEqual(["taken", "undone", "given back"]);
      expect(await left()).toBe(1);
      expect(work.begun).toBe(0);
    },
  );

  it("while a hook above the limiter runs, with an error handler that looks for another route: nobody was counted, and nothing says that somebody was", async () => {
    const { limits, codes } = watchLimits({
      open: concurrency(5),
      perUser: rate(5, { minutes: 1 }),
    });
    const hook = new Work();
    const app = new TestApp(connection);
    app.app.addHook("onRequest", async () => void (await hook.run()));
    app.app.setErrorHandler((_error, _request, reply) => reply.callNotFound());
    await app.app.register(fastifyLimiter(limits), { open: byAddress, perUser: () => "ada" });
    app.app.post("/", async () => "x");
    await app.listen();
    const leaves = await app.send("/", { method: "POST", body: { a: 1 } });
    await until(() => hook.open === 1);
    await leaves.leave();
    hook.end();
    await settle();
    const all = await limits.inspect({ open: me, perUser: "ada" });
    expect([all.open?.left, all.perUser?.left]).toEqual([5, 5]);
    expect(codes()).toEqual([]);
  });

  it("because the app itself closes the connection in a hook: it holds nothing, and its handler never runs", async () => {
    const { limits, left } = limitOpen();
    const [hook, work] = [new Work(), new Work()];
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: () => me });
    app.app.addHook("preHandler", async (_request, reply) => {
      reply.raw.destroy();
      await hook.run();
    });
    app.app.post("/", work.run);
    await app.listen();
    const sent = await app.send("/", { method: "POST", body: { a: 1 } });
    await until(() => hook.open === 1);
    expect(await sent.answer).toBeUndefined();
    hook.end();
    await settle();
    expect(await left()).toBe(1);
    expect(work.begun).toBe(0);
  });

  it.each(["onRequest", "preHandler"])(
    "while a hook runs at %s, on a route that runs all the same: its place stays through the hook and the handler, whichever limiter was told so",
    async (at) => {
      const { limits, left, codes } = limitOpen();
      const others = watchLimits({ more: rate(10, { minutes: 1 }) });
      const [limiter, anotherLimiter] = [fastifyLimiter(limits), fastifyLimiter(others.limits)];
      const [hook, work] = [new Work(), new Work()];
      const app = new TestApp(connection);
      await app.app.register(limiter, { open: byAddress });
      await app.app.register(anotherLimiter, { more: byAddress });
      app.app.addHook(at as "preHandler", async () => void (await hook.run()));
      let wasTold: boolean | undefined;
      const marks = {
        ...limiter.route({ open: byAddress }),
        ...anotherLimiter.route({}, { runWhenCallerLeft: true }),
      };
      app.app.get("/", marks, async (request) => {
        await work.run();
        wasTold = limiter.held(request)?.signal.aborted;
      });
      await app.listen();
      const leaves = await app.send("/");
      await until(() => hook.open === 1);
      await leaves.leave();
      expect(await left()).toBe(0);
      hook.end();
      await until(() => work.open === 1);
      expect(await left()).toBe(0);
      work.end();
      await until(async () => (await left()) === 1);
      expect(wasTold).toBe(false);
      expect(codes()).toEqual([]);
    },
  );

  it("while its handler works: the work is told, and its place goes when the work has ended and not before", async () => {
    const { limits, left, codes } = limitOpen();
    const limiter = fastifyLimiter(limits);
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(limiter, { open: byAddress });
    let signal: AbortSignal | undefined;
    app.app.get("/", (request) => {
      signal = limiter.held(request)?.signal as AbortSignal;
      return work.run();
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    expect(signal?.aborted).toBe(false);
    await leaves.leave();
    expect(signal?.aborted).toBe(true);
    expect((await app.ask("/")).status).toBe(429);
    work.end();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("before a handler throws: its place is free afterwards", async () => {
    const { limits, left } = limitOpen();
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", async () => {
      await work.run();
      throw new Error("no database");
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    await leaves.leave();
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
  });

  it("before a handler that returns no promise has answered: its place stays until it does", async () => {
    const { limits, left, codes } = limitOpen();
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", (_request, reply) => {
      void work.run().then((text) => reply.send(text));
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    const timers = vi.getTimerCount();
    await leaves.leave();
    expect((await app.ask("/")).status).toBe(429);
    work.end();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timers);
  });

  it.each<{ way: string; answer: (reply: FastifyReply) => unknown }>([
    { way: "returned nothing", answer: () => undefined },
    { way: "waits for one that something else would send", answer: (reply) => reply },
    { way: "waits for it in between", answer: async (reply) => void (await reply) },
  ])(
    "and nobody ever answers, from a handler that $way: its place goes after 30 seconds, and that is reported",
    async ({ answer }) => {
      const { limits, left, notices } = limitOpen(undefined, { minutes: 15 });
      const app = new TestApp(connection);
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      app.app.get("/later", (_request, reply) => answer(reply));
      await app.listen();
      const leaves = await app.send("/later");
      await settle();
      await leaves.leave();
      await pass(29 * SECOND);
      expect(await left()).toBe(0);
      expect(notices).toEqual([]);
      await pass(SECOND);
      expect(await left()).toBe(1);
      expect(notices).toMatchObject([{ code: "WORK_END_NOT_SEEN", route: "GET /later" }]);
    },
  );

  it("again and again, and its handler never answers: it gets no more room than its limit", async () => {
    const { limits } = watchLimits({ open: concurrency(5) }, { longestWork: { minutes: 15 } });
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    let began = 0;
    app.app.get("/", () => {
      began += 1;
    });
    await app.listen();
    for (let round = 0; round < 4; round++) {
      const all = await Promise.all(Array.from({ length: 10 }, () => app.send("/")));
      await settle();
      await Promise.all(all.map((sent) => sent.leave()));
      await pass(7 * SECOND);
    }
    expect(began).toBe(5);
    await pass(3 * SECOND);
    expect((await limits.inspect({ open: me })).open?.left).toBe(5);
  });

  it("in the middle of an answer that the app writes by itself, without telling Fastify: its place goes", async () => {
    const { limits, left, codes } = limitOpen();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", async (_request, reply) => {
      reply.raw.writeHead(200, { "content-type": "text/event-stream" });
      reply.raw.write("data: x\n\n");
      return reply;
    });
    await app.listen();
    const leaves = await app.send("/");
    await leaves.answer;
    expect(await left()).toBe(0);
    await leaves.leave();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("before anybody answered a handler that works on behind `await reply`: its place stays as long as it works, where Fastify lets it go on", async () => {
    const { limits, left } = limitOpen(undefined, { minutes: 15 });
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    const work = new Work();
    app.app.get("/", async (_request, reply) => {
      await reply;
      await work.run();
    });
    await app.listen();
    const leaves = await app.send("/");
    await settle();
    await leaves.leave();
    await pass(60 * SECOND);
    expect(await left()).toBe(connection.answersTwice ? 0 : 1);
    work.end();
    await settle();
    await pass(30 * SECOND);
    expect(await left()).toBe(1);
  });

  it("because the app closes the connection, right before it answers: the place stays as long as the handler works on behind `await reply`", async () => {
    const { limits, left } = limitOpen();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    const work = new Work();
    app.app.get("/", async (request, reply) => {
      // Behind a file, Node tells of a closed connection only after everything that is due at once.
      readFile(import.meta.filename, () => {
        request.raw.socket.destroy();
        reply.send("x");
      });
      await reply;
      await work.run();
    });
    await app.listen();
    await app.send("/");
    await until(() => work.open === 1);
    await settle();
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
  });

  it.each([1, 2])(
    "before anybody answered a handler that waits for its reply: a later answer without a body passes the hooks and gives the place back, behind %i limiters",
    async (limiters) => {
      const { limits, left, codes } = limitOpen();
      const app = new TestApp(connection);
      for (let one = 0; one < limiters; one++)
        await app.app.register(fastifyLimiter(one === 0 ? limits : limitOpen().limits), {
          open: byAddress,
        });
      const statuses: number[] = [];
      app.app.addHook("onSend", async (_request, reply) => void statuses.push(reply.statusCode));
      const work = new Work();
      app.app.get("/", async (_request, reply) => {
        void work.run().then(() => reply.code(204).send());
        await reply;
      });
      await app.listen();
      const leaves = await app.send("/");
      await until(() => work.open === 1);
      await leaves.leave();
      expect(await left()).toBe(0);
      work.end();
      await settle();
      expect(statuses).toEqual([204]);
      expect(await left()).toBe(1);
      expect(codes()).toEqual([]);
    },
  );

  it("before anybody answered a hook that waits for its reply: only the later answer is sent", async () => {
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limitOpen().limits), { open: byAddress });
    const statuses: number[] = [];
    app.app.addHook("onSend", async (_request, reply) => void statuses.push(reply.statusCode));
    const work = new Work();
    app.app.addHook("onRequest", async (_request, reply) => {
      void work.run().then(() => reply.code(420).send("later"));
      await reply;
    });
    app.app.get("/", async () => "in");
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    await leaves.leave();
    await settle();
    work.end();
    await settle();
    expect(statuses).toEqual([420]);
  });

  it("while the app writes its refusal: only that is sent, also behind a slow hook", async () => {
    const { limits } = limitOpen();
    const page = new Work();
    const refuse = async (_refused: unknown, _request: FastifyRequest, reply: FastifyReply) => {
      await page.run();
      reply.code(420).send("later");
    };
    const app = new TestApp(connection);
    const statuses: number[] = [];
    app.app.addHook("onSend", async (_request, reply) => {
      statuses.push(reply.statusCode);
      await settle();
    });
    await app.app.register(fastifyLimiter(limits, { refuse }), { open: byAddress });
    const work = new Work();
    app.app.get("/", work.run);
    await app.listen();
    const first = await app.send("/");
    await until(() => work.open === 1);
    const leaves = await app.send("/");
    await until(() => page.open === 1);
    await leaves.leave();
    page.end();
    await settle();
    await settle();
    expect(statuses).toEqual([420]);
    work.end();
    expect((await first.read()).status).toBe(200);
  });

  // An older Fastify answers twice by itself when a caller leaves during a hook behind an answer.
  it.each(connection.answersTwice ? ["takes it over"] : ["takes it over", "answers"])(
    "while it waits for room, after a time limit of the app $0: nothing answers a second time",
    async (way) => {
      const { limits, left } = limitOpen({ overLimit: { waitUpTo: { seconds: 30 } } });
      const lines: string[] = [];
      const stream = { write: (line: string) => void lines.push(line) };
      const app = new TestApp(connection, { logger: { level: "warn", stream } });
      app.app.addHook("onRequest", (request, reply: FastifyReply, done) => {
        const end = () => (way === "answers" ? reply.code(504).send("slow") : reply.hijack());
        if (request.url === "/hurried") setTimeout(end, SECOND);
        done();
      });
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      const work = new Work();
      const hook = new Work();
      app.app.addHook("onSend", async (request) => {
        if (request.url === "/hurried") await hook.run();
      });
      for (const url of ["/", "/hurried"]) app.app.get(url, work.run);
      await app.listen();
      const first = await app.send("/");
      await until(() => work.open === 1);
      const leaves = await app.send("/hurried");
      await settle();
      await pass(SECOND);
      await until(() => hook.open === (way === "answers" ? 1 : 0));
      await leaves.leave();
      expect(hook.begun).toBe(way === "answers" ? 1 : 0);
      hook.end();
      await settle();
      expect(lines).toEqual([]);
      work.end();
      await first.read();
      await until(async () => (await left()) === 1);
      expect(work.begun).toBe(1);
    },
  );

  it("while its handler works: its place stays until the work ends, however long that takes", async () => {
    const { limits, left, codes } = limitOpen(undefined, { minutes: 15 });
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", work.run);
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    await leaves.leave();
    await pass(300 * SECOND);
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("before something else sends the answer that its handler waits for: its place stays until then", async () => {
    const { limits, left, codes } = limitOpen();
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", async (_request, reply) => {
      void work.run().then((text) => reply.send(text));
      return reply;
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    await leaves.leave();
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("while its handler works on after sending the answer: its place stays until that is done", async () => {
    const { limits, left } = limitOpen();
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", async (_request, reply) => {
      const answer = new Readable({ read: () => undefined });
      answer.push("a piece");
      reply.send(answer);
      await work.run();
      return reply;
    });
    await app.listen();
    const leaves = await app.send("/");
    await leaves.answer;
    await leaves.leave();
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
  });

  it("after the whole answer, while its handler works on: the work isn't told to stop, and its place stays until its end", async () => {
    const { limits, left } = limitOpen();
    const limiter = fastifyLimiter(limits);
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(limiter, { open: byAddress });
    let signal: AbortSignal | undefined;
    app.app.get("/", async (request, reply) => {
      signal = limiter.held(request)?.signal as AbortSignal;
      reply.send("x");
      await work.run();
    });
    await app.listen();
    const sent = await app.send("/");
    expect((await sent.read()).body).toBe("x");
    await sent.leave();
    expect(signal?.aborted).toBe(false);
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
  });

  it("before the app has written the answer that a hook took over: its place goes, also on a route that runs all the same", async () => {
    const { limits, left } = limitOpen();
    const limiter = fastifyLimiter(limits);
    const app = new TestApp(connection);
    await app.app.register(limiter);
    let isTakenOver = false;
    const mark = limiter.route({ open: byAddress }, { runWhenCallerLeft: true });
    const preHandler = async (_request: FastifyRequest, reply: FastifyReply) => {
      reply.hijack();
      isTakenOver = true;
    };
    app.app.get("/", { ...mark, preHandler }, async () => "never");
    await app.listen();
    const leaves = await app.send("/");
    await until(() => isTakenOver);
    expect(await left()).toBe(0);
    await leaves.leave();
    await until(async () => (await left()) === 1);
  });

  it("before the app writes its answer by itself: what something else has put on `writeHead` is still called", async () => {
    const { limits } = limitOpen();
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    const written: unknown[] = [];
    app.app.get("/", async (_request, reply) => {
      const { raw } = reply;
      const before = raw.writeHead;
      raw.writeHead = ((...all: Parameters<typeof before>) => {
        written.push(all);
        return before.apply(raw, all);
      }) as typeof before;
      await work.run();
      reply.hijack();
      raw.writeHead(201, { "x-more": "yes" });
      raw.end();
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    await leaves.leave();
    work.end();
    await settle();
    expect(written).toEqual([[201, { "x-more": "yes" }]]);
  });

  it("before the app writes an answer without a status: it meets no error that Node wouldn't throw", async () => {
    const { limits } = limitOpen();
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    const errors: unknown[] = [];
    app.app.get("/", async (_request, reply) => {
      await work.run();
      reply.hijack();
      try {
        reply.raw.writeHead(undefined as unknown as number);
      } catch (error) {
        errors.push((error as NodeJS.ErrnoException).code);
      }
      reply.raw.end();
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    await leaves.leave();
    work.end();
    await settle();
    expect(errors).toEqual(
      connection.protocol === Protocol.HTTP_1 ? ["ERR_HTTP_INVALID_STATUS_CODE"] : [],
    );
  });

  it("before the handler takes the answer over, while other code of the app waits for the reply: its place goes with the handler", async () => {
    const { limits, left, codes } = limitOpen();
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", async (_request, reply) => {
      reply.then(
        () => undefined,
        () => undefined,
      );
      await work.run();
      reply.hijack();
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    await leaves.leave();
    await settle();
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it.each<{ way: string; answer: (stream: Readable, reply: FastifyReply) => unknown }>([
    { way: "returns it", answer: async (stream) => stream },
    { way: "returns reply.send", answer: async (stream, reply) => reply.send(stream) },
    { way: "awaits reply.send", answer: async (stream, reply) => void (await reply.send(stream)) },
    {
      way: "sends it and returns the reply",
      answer: async (stream, reply) => {
        reply.send(stream);
        return reply;
      },
    },
    { way: "returns no promise", answer: (stream, reply) => void reply.send(stream) },
  ])(
    "in the middle of a stream, when the handler $way: its place goes, and it goes at the end of the stream too",
    async ({ answer }) => {
      const { limits, left, codes } = limitOpen();
      const app = new TestApp(connection);
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      let stream = new Readable();
      app.app.get("/", (_request, reply) => {
        stream = new Readable({ read: () => undefined });
        stream.push("a piece");
        return answer(stream, reply);
      });
      await app.listen();
      const stays = await app.send("/");
      await stays.answer;
      expect((await app.ask("/")).status).toBe(429);
      stream.push(null);
      expect((await stays.read()).body).toBe("a piece");
      await until(async () => (await left()) === 1);
      expect(codes()).toEqual([]);
      const leaves = await app.send("/");
      await leaves.answer;
      await leaves.leave();
      await until(async () => (await left()) === 1);
      expect(codes()).toEqual([]);
    },
  );

  it.each<{ way: string; answer: (reply: FastifyReply, stream: Readable) => unknown }>([
    { way: "only sends it", answer: (reply, stream) => void reply.send(stream) },
    { way: "returns what it sends", answer: async (reply, stream) => reply.send(stream) },
    { way: "waits for it", answer: async (reply, stream) => void (await reply.send(stream)) },
    {
      way: "waits for it only afterwards",
      answer: async (reply, stream) => {
        reply.send(stream);
        await once(reply.raw, "close");
        await settle();
        await reply;
      },
    },
  ])(
    "isn't blamed for a stream that fails in the middle, when the handler $way: the place goes, and nothing is reported",
    async ({ answer }) => {
      const { limits, left, codes } = limitOpen();
      const app = new TestApp(connection);
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      const stream = new Readable({ read: () => undefined });
      app.app.get("/", (_request, reply) => {
        stream.push("a piece");
        return answer(reply, stream);
      });
      await app.listen();
      const sent = await app.send("/");
      await sent.answer;
      expect(await left()).toBe(0);
      stream.destroy(new Error("the disk is gone"));
      await until(async () => (await left()) === 1);
      expect(codes()).toEqual([]);
    },
  );

  it.each<{
    way: string;
    asking?: Asking;
    answer: (reply: FastifyReply) => Promise<unknown>;
  }>([
    { way: "is sent and awaited", answer: async (reply) => void (await reply.send("x")) },
    {
      way: "is sent, and then the reply is awaited",
      answer: async (reply) => {
        reply.send("x");
        await reply;
      },
    },
    {
      way: "is taken over, and then the reply is awaited",
      answer: async (reply) => {
        reply.hijack();
        reply.raw.end("x");
        await reply;
      },
    },
    {
      way: "is sent while the reply is awaited",
      answer: async (reply) => {
        setImmediate(() => reply.send("x"));
        await reply;
      },
    },
    ...[
      { to: "a request with a body", asking: { method: "POST", body: { a: 1 } } },
      { to: "a HEAD", asking: { method: "HEAD" } },
    ].map(({ to, asking }) => ({
      way: `is sent while the reply is awaited, to ${to}`,
      asking,
      answer: async (reply: FastifyReply) => {
        setImmediate(() => reply.send("x"));
        await reply;
      },
    })),
  ])(
    "code behind an answer that $way runs exactly when it does without the library",
    async ({ asking = {}, answer }) => {
      const runsBehind = async (isLimited: boolean, leaves: boolean) => {
        const { limits, left } = limitOpen();
        const work = new Work();
        const app = new TestApp(connection);
        if (isLimited) await app.app.register(fastifyLimiter(limits), { open: byAddress });
        const ran: string[] = [];
        app.app.addHook("onResponse", async () => void ran.push("onResponse"));
        app.app.all("/", async (_request, reply) => {
          await work.run();
          await answer(reply);
          ran.push("handler");
          return reply;
        });
        await app.listen();
        const sent = await app.send("/", asking);
        await until(() => work.open === 1);
        if (leaves) await sent.leave();
        work.end();
        if (!leaves) await sent.read();
        await settle();
        expect(await left()).toBe(1);
        return ran;
      };
      for (const leaves of [false, true])
        expect(await runsBehind(true, leaves)).toEqual(await runsBehind(false, leaves));
    },
  );

  it("in the middle of an upload: its place goes when the handler waits for the end as Node says, or stops at the signal", async () => {
    const { limits, left } = limitOpen();
    const limiter = fastifyLimiter(limits);
    const app = new TestApp(connection);
    await app.app.register(limiter, { open: byAddress });
    app.app.addContentTypeParser("application/octet-stream", (_request, body, done) => {
      done(null, body);
    });
    const began: string[] = [];
    app.app.post("/finished", async (request) => {
      began.push("finished");
      await finished((request.body as Readable).resume());
    });
    app.app.post("/signal", async (request) => {
      began.push("signal");
      await once(limiter.held(request)?.signal as AbortSignal, "abort");
    });
    await app.listen();
    for (const way of ["finished", "signal"]) {
      const leaves = await app.send(`/${way}`, {
        method: "POST",
        type: "application/octet-stream",
      });
      leaves.body.write("a piece");
      await until(() => began.includes(way));
      expect(await left()).toBe(0);
      await leaves.leave();
      await until(async () => (await left()) === 1);
    }
  });

  it("before a handler that never ends: its place goes after `longestWork`, and that is reported", async () => {
    const { limits, left, notices } = limitOpen();
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/hangs", work.run);
    await app.listen();
    const leaves = await app.send("/hangs");
    await until(() => work.open === 1);
    await leaves.leave();
    await pass(29 * SECOND);
    expect(await left()).toBe(0);
    await pass(31 * SECOND);
    expect(await left()).toBe(1);
    expect(notices).toMatchObject([{ code: "WORK_TOO_LONG", limit: "open", route: "GET /hangs" }]);
  });

  it.each(["before", "after"])(
    "and whose answer then fails in a hook that was added %s the limiter: its place is free",
    async (when) => {
      const { limits, left } = limitOpen();
      const work = new Work();
      const app = new TestApp(connection);
      const addBrokenHook = () =>
        app.app.addHook("onSend", async () => {
          throw new Error("the sessions are away");
        });
      if (when === "before") addBrokenHook();
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      if (when === "after") addBrokenHook();
      app.app.get("/", async (_request, reply) => {
        await work.run();
        return reply.send("x");
      });
      await app.listen();
      const leaves = await app.send("/");
      await until(() => work.open === 1);
      await leaves.leave();
      work.end();
      await until(async () => (await left()) === 1);
    },
  );

  it("isn't left behind by work that waits for a slow reader: it keeps its place until its own end", async () => {
    const { limits, left } = limitOpen();
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", async (_request, reply) => {
      await reply.send(Readable.from(["x".repeat(8_000_000)]));
      await work.run();
    });
    await app.listen();
    const slow = await app.send("/");
    await slow.answer;
    await settle();
    expect(await left()).toBe(0);
    await slow.read();
    await until(() => work.open === 1);
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
  });

  it("reads the whole answer slowly, and its handler waits for that: its place stays until the handler has ended", async () => {
    const { limits, left, codes } = limitOpen(undefined, { minutes: 15 });
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    const large = Buffer.alloc(8_000_000);
    const cleanUp = new Work();
    app.app.get("/", async (_request, reply) => {
      setImmediate(() => reply.send(large));
      await reply;
      await cleanUp.run();
    });
    await app.listen();
    const slow = await app.send("/");
    await slow.answer;
    await pass(60 * SECOND);
    expect(cleanUp.begun).toBe(0);
    expect(await left()).toBe(0);
    await slow.read();
    await until(() => cleanUp.open === 1);
    expect(await left()).toBe(0);
    cleanUp.end();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it.each(["text", "bytes"])(
    "isn't waited for when it only reads slowly: an answer in one piece of %s holds nothing once it was handed over",
    async (kind) => {
      const { limits, left } = limitOpen();
      const app = new TestApp(connection);
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      const large = "x".repeat(8_000_000);
      app.app.get("/", async () => (kind === "text" ? large : Buffer.from(large)));
      await app.listen();
      const slow = await app.send("/");
      await until(async () => (await slow.answer) !== undefined && (await left()) === 1);
      expect((await slow.read()).body.length).toBe(large.length);
    },
  );
});

describeEachFastify("many requests on one connection, with $version", (version) => {
  const connection = { ...version, protocol: Protocol.HTTP_1 };

  it("sent without waiting for the answers: when the caller leaves, the work of each is told, and every place goes", async () => {
    const warn = vi.spyOn(process, "emitWarning");
    onTestFinished(() => warn.mockRestore());
    const { limits } = watchLimits({ open: concurrency(20) });
    const limiter = fastifyLimiter(limits);
    const app = new TestApp(connection);
    await app.app.register(limiter, { open: byAddress });
    let working = 0;
    app.app.get("/", async (request) => {
      working += 1;
      await once(limiter.held(request)?.signal as AbortSignal, "abort");
    });
    await app.listen();
    const caller = connect(app.port, "127.0.0.1");
    caller.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n".repeat(20));
    await until(() => working === 20);
    caller.destroy();
    await until(async () => (await limits.inspect({ open: me })).open?.left === 20);
    // Node does, of more than ten listeners at one connection.
    expect(warn).not.toHaveBeenCalled();
  });

  it("one after the other are forgotten when they are over, although the connection stays", async () => {
    setFlagsFromString("--expose-gc");
    const collectGarbage: () => void = runInNewContext("gc");
    const { limits, left } = limitOpen();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    const requests: WeakRef<FastifyRequest>[] = [];
    app.app.get("/", async (request) => {
      requests.push(new WeakRef(request));
      return "x";
    });
    await app.listen();
    const caller = connect(app.port, "127.0.0.1");
    caller.resume();
    for (let i = 1; i <= 30; i++) {
      caller.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
      await until(async () => requests.length === i && (await left()) === 1);
    }
    await until(() => {
      collectGarbage();
      return requests.filter((one) => one.deref() !== undefined).length < 5;
    });
    caller.destroy();
  });

  it("sent without waiting for the answers: when the caller leaves behind the first answer, the work of the others is told", async () => {
    const { limits } = watchLimits({ open: concurrency(5) });
    const limiter = fastifyLimiter(limits);
    const app = new TestApp(connection);
    await app.app.register(limiter, { open: byAddress });
    const first = new Work();
    let working = 0;
    app.app.get("/", async (request) => {
      working += 1;
      if (working === 1) return first.run();
      return once(limiter.held(request)?.signal as AbortSignal, "abort");
    });
    await app.listen();
    const caller = connect(app.port, "127.0.0.1");
    caller.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n".repeat(3));
    await until(() => working === 3);
    first.end();
    await once(caller, "data");
    await until(async () => (await limits.inspect({ open: me })).open?.left === 3);
    caller.destroy();
    await until(async () => (await limits.inspect({ open: me })).open?.left === 5);
  });

  it("sent without waiting for the answers: one whose body a hook has sent on to another server is answered too", async () => {
    const { limits, left } = limitOpen();
    const limiter = fastifyLimiter(limits);
    const app = new TestApp(connection);
    app.app.addHook("onRequest", async (request) => {
      if (request.method === "POST") sendBodyOn(request);
    });
    await app.app.register(limiter);
    const first = new Work();
    app.app.get("/", first.run);
    app.app.post("/", limiter.route({ open: () => me }), async () => "sent on");
    await app.listen();
    const caller = connect(app.port, "127.0.0.1");
    caller.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    caller.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    await until(() => first.open === 1);
    await settle();
    first.end();
    expect(await text(caller)).toContain("sent on");
    await until(async () => (await left()) === 1);
  });

  it("one after the other leave no listeners behind", async () => {
    const { limits, left } = limitOpen();
    const app = new TestApp(connection);
    // Above the limiter, so it counts what stands at a connection that has waited for this request.
    const counts: number[] = [];
    app.app.addHook("onRequest", async ({ raw: { socket } }) => {
      counts.push(socket.eventNames().reduce((sum, name) => sum + socket.listenerCount(name), 0));
    });
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", async () => "x");
    await app.listen();
    const caller = connect(app.port, "127.0.0.1");
    caller.resume();
    for (let i = 1; i <= 50; i++) {
      caller.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
      await until(async () => counts.length === i && (await left()) === 1);
    }
    caller.destroy();
    expect(new Set(counts)).toEqual(new Set([counts[0]]));
  });

  it("over HTTP/2, an answered request leaves no listener of ours at its stream, which stays in memory for longer", async () => {
    const { limits, left } = limitOpen();
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_2 });
    let onArrival = 0;
    let stream: ServerHttp2Stream | undefined;
    // Above the limiter.
    app.app.addHook("onRequest", async ({ raw }) => {
      ({ stream } = raw as unknown as Http2ServerRequest);
      onArrival = stream.listenerCount("aborted");
    });
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", async () => "x");
    await app.listen();
    await app.ask("/");
    await until(async () => stream?.closed === true && (await left()) === 1);
    expect(stream?.listenerCount("aborted")).toBe(onArrival);
  });
});
