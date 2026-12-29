import { once } from "node:events";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteShorthandOptions,
} from "fastify";
import { concurrency, failures, rate, skip } from "limitwell";
import { describe, expect, it } from "vitest";
import { beforeHandler, fastifyLimiter } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, settle, until } from "./moved-time.ts";
import {
  byAddress,
  describeEachConnection,
  describeEachFastify,
  me,
  TestApp,
  watchLimits,
} from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

const quarter = { minutes: 15 } as const;
const failed = (_request: FastifyRequest, reply: FastifyReply) => reply.statusCode === 401;

/** So many failed attempts for each caller. */
function limitSignIns(size: number) {
  const watched = watchLimits({ signIns: failures(size, quarter) });
  const left = async () => (await watched.limits.inspect({ signIns: me })).signIns?.left;
  return { ...watched, left, limiter: fastifyLimiter(watched.limits, { failed }) };
}

const isRight = (request: FastifyRequest) => request.headers["x-password"] === "right";
const withPassword = (password: string) => ({ headers: { "x-password": password } });
const rights = [{ password: "right" }, { password: "wrong" }];

interface SlowRefusal {
  readonly refuses: string;
  readonly behind: string;
  readonly add: (app: FastifyInstance, slow: Work) => unknown;
}

const wrongPassword = (request: FastifyRequest) =>
  Object.assign(new Error("no"), { statusCode: isRight(request) ? 500 : 401 });

const WITH_ERROR: readonly Pick<SlowRefusal, "refuses" | "add">[] = [
  {
    refuses: "throws",
    add: (app) =>
      app.addHook("preHandler", async (request) => {
        throw wrongPassword(request);
      }),
  },
  {
    refuses: "calls back with an error",
    add: (app) =>
      app.addHook("preHandler", (request, _reply, done) => done(wrongPassword(request))),
  },
  {
    refuses: "sends an error",
    add: (app) =>
      app.addHook("preHandler", async (request, reply) => reply.send(wrongPassword(request))),
  },
];

const BEHIND_ERROR: readonly Pick<SlowRefusal, "behind" | "add">[] = [
  {
    behind: "a hook for errors",
    add: (app, slow) => app.addHook("onError", async () => void (await slow.run())),
  },
  {
    behind: "an error handler",
    add: (app, slow) =>
      app.setErrorHandler(async ({ statusCode = 500 }: FastifyError, _request, reply) => {
        await slow.run();
        return reply.code(statusCode).send("no");
      }),
  },
];

/** Its status stands only when the slow part is through. */
const SLOW_REFUSALS: readonly SlowRefusal[] = [
  ...WITH_ERROR.flatMap(({ refuses, add }) =>
    BEHIND_ERROR.map((slowly) => ({
      refuses,
      behind: slowly.behind,
      add: (app: FastifyInstance, slow: Work) => {
        slowly.add(app, slow);
        add(app, slow);
      },
    })),
  ),
  ...["an onSend hook", "an onSend hook that gives a stream which has ended"].map((behind) => ({
    refuses: "sends an answer",
    behind,
    add: (app: FastifyInstance, slow: Work) => {
      app.addHook("onSend", async (request, reply, payload) => {
        await slow.run();
        if (!isRight(request)) reply.code(401);
        if (behind === "an onSend hook") return payload;
        const ended = Readable.from([]);
        await finished(ended.resume());
        return ended;
      });
      app.addHook("preHandler", async (_request, reply) => reply.send("x"));
    },
  })),
];

describeEachConnection("a sign-in over $protocol with $version", (connection) => {
  it("lets 5 of 100 wrong passwords at once reach the check, and every right one", async () => {
    const { limiter, left } = limitSignIns(5);
    const app = new TestApp(connection);
    await app.app.register(limiter);
    let checked = 0;
    app.app.post("/", limiter.route({ signIns: byAddress }), async (request, reply) => {
      checked += 1;
      await settle();
      return isRight(request) ? "in" : reply.code(401).send("no");
    });
    await app.listen();
    const askAll = async (times: number, password: string) => {
      const asking = { method: "POST", ...withPassword(password) };
      const all = await Promise.all(Array.from({ length: times }, () => app.ask("/", asking)));
      return all.map(({ status }) => status).sort();
    };
    expect(new Set(await askAll(40, "right"))).toEqual(new Set([200]));
    expect(await left()).toBe(5);
    checked = 0;
    expect(await askAll(100, "wrong")).toEqual([...Array(5).fill(401), ...Array(95).fill(429)]);
    expect(checked).toBe(5);
    expect(await askAll(1, "right")).toEqual([429]);
  });

  describe.each(rights)("with a $password password, whose sender leaves", ({ password }) => {
    const isLimitedAfterwards = password === "wrong";

    it.each<{ way: string; answer: (reply: FastifyReply, status: number) => unknown }>([
      { way: "returns it", answer: () => "x" },
      { way: "returns reply.send", answer: (reply) => reply.send("x") },
      { way: "awaits reply.send", answer: async (reply) => void (await reply.send("x")) },
      {
        way: "sends it and returns the reply",
        answer: (reply) => {
          reply.send("x");
          return reply;
        },
      },
      {
        way: "throws, perhaps because its signal told it to stop",
        answer: () => {
          throw new Error("stopped");
        },
      },
      { way: "returns an error", answer: () => new Error("stopped") },
      {
        way: "throws a refusal with its status",
        answer: (reply, status) => {
          reply.code(200);
          if (status === 401) throw Object.assign(new Error("no"), { statusCode: status });
          return "x";
        },
      },
      {
        way: "returns a web Response",
        answer: (reply, status) => {
          reply.code(200);
          return new Response("x", { status });
        },
      },
      {
        way: "leaves the status to a hook",
        answer: (reply, status) => {
          reply.code(200).header("x-status", status);
          return "x";
        },
      },
    ])(
      "counts as what it was when the handler $way, also behind a slow hook",
      async ({ answer }) => {
        const { limiter } = limitSignIns(1);
        const work = new Work();
        const app = new TestApp(connection);
        await app.app.register(limiter, { signIns: byAddress });
        app.app.addHook("onSend", async (_request, reply) => {
          await settle();
          const status = reply.getHeader("x-status");
          if (status !== undefined) reply.code(Number(status));
        });
        app.app.get("/", async (request, reply) => {
          if (request.headers["x-slow"]) await work.run();
          const status = isRight(request) ? 200 : 401;
          reply.code(status);
          return answer(reply, status);
        });
        await app.listen();
        const { headers } = withPassword(password);
        const leaves = await app.send("/", { headers: { ...headers, "x-slow": "yes" } });
        await until(() => work.open === 1);
        await leaves.leave();
        work.end();
        const { headers: known } = withPassword("right");
        const next = await app.ask("/", { headers: known });
        const { status } = next;
        expect(status === 429).toBe(isLimitedAfterwards);
      },
    );

    it.each([
      { method: "GET", gives: "the reply" },
      { method: "POST", gives: "the reply" },
      { method: "GET", gives: "nothing" },
      { method: "POST", gives: "nothing" },
    ])(
      "counts as what it was when something else answers after a handler that returned $gives, for a $method",
      async ({ method, gives }) => {
        const { limiter } = limitSignIns(1);
        const work = new Work();
        const app = new TestApp(connection);
        await app.app.register(limiter, { signIns: byAddress });
        app.app.route({
          method: ["GET", "POST"],
          url: "/",
          handler: (request, reply) => {
            const code = isRight(request) ? 200 : 401;
            if (request.headers["x-slow"]) void work.run().then(() => reply.code(code).send());
            else reply.code(code).send();
            return gives === "nothing" ? undefined : reply;
          },
        });
        await app.listen();
        const headers = { "x-slow": "yes", ...withPassword(password).headers };
        const body = method === "POST" ? { body: { a: 1 } } : {};
        const leaves = await app.send("/", { method, headers, ...body });
        await until(() => work.open === 1);
        await leaves.leave();
        work.end();
        const next = await app.ask("/", withPassword("right"));
        expect(next.status).toBe(isLimitedAfterwards ? 429 : 200);
      },
    );

    it.each([
      { hook: "onRequest", stands: "below", method: "GET" },
      { hook: "onRequest", stands: "below", method: "POST" },
      { hook: "preParsing", stands: "below", method: "GET" },
      { hook: "preParsing", stands: "below", method: "POST" },
      { hook: "preValidation", stands: "above", method: "GET" },
      { hook: "preValidation", stands: "below", method: "POST" },
      { hook: "preHandler", stands: "above", method: "GET" },
      { hook: "preHandler", stands: "below", method: "POST" },
    ])(
      "counts as what it was when a hook at $hook $stands the limiter checks it, for a $method, also when its answer takes a moment",
      async ({ hook, stands, method }) => {
        const { limiter } = limitSignIns(1);
        const work = new Work();
        const app = new TestApp(connection);
        if (stands === "below") await app.app.register(limiter, { signIns: byAddress });
        app.app.addHook(hook as "preHandler", async (request, reply) => {
          if (request.headers["x-slow"]) await work.run();
          if (!isRight(request)) return reply.code(401).send({ no: "entry" });
          return undefined;
        });
        app.app.addHook("preSerialization", async () => settle());
        if (stands === "above") await app.app.register(limiter, { signIns: byAddress });
        app.app.route({ method: ["GET", "POST"], url: "/", handler: async () => "in" });
        await app.listen();
        const headers = { "x-slow": "yes", ...withPassword(password).headers };
        const body = method === "POST" ? { body: { a: 1 } } : {};
        const leaves = await app.send("/", { method, headers, ...body });
        await until(() => work.open === 1);
        await leaves.leave();
        work.end();
        const next = await app.ask("/", withPassword("right"));
        expect(next.status).toBe(isLimitedAfterwards ? 429 : 200);
      },
    );
  });

  it.each<{ where: string; add: (app: FastifyInstance, check: () => Promise<unknown>) => unknown }>(
    [
      {
        where: "in its handler",
        add: (app, check) =>
          app.get("/", async (_request, reply) => {
            await check();
            return reply.code(401).send("no");
          }),
      },
      {
        where: "in a handler that returns no promise",
        add: (app, check) =>
          app.get("/", (_request, reply) => {
            void check().then(() => reply.code(401).send("no"));
          }),
      },
      {
        where: "in a hook",
        add: (app, check) => {
          app.addHook("preHandler", async (_request, reply) => {
            await check();
            return reply.code(401).send("no");
          });
          app.get("/", async () => "in");
        },
      },
    ],
  )(
    "is checked no more than 5 times $where, however many senders hang up and come again",
    async ({ add }) => {
      const { limiter, left } = limitSignIns(5);
      const app = new TestApp(connection);
      await app.app.register(limiter, { signIns: byAddress });
      const check = new Work();
      add(app.app, check.run);
      await app.listen();
      for (let round = 0; round < 4; round++) {
        const all = await Promise.all(Array.from({ length: 10 }, () => app.send("/")));
        await until(() => check.open === 5);
        await Promise.all(all.map((sent) => sent.leave()));
        await pass(7 * SECOND);
      }
      check.end();
      await settle();
      expect(check.begun).toBe(5);
      expect(await left()).toBe(0);
      expect((await app.ask("/")).status).toBe(429);
    },
  );

  it.each([
    { where: "its handler", limit: "the route names", counted: 5 },
    { where: "a hook", limit: "the route names", counted: 5 },
    { where: "its handler", limit: "holds for all routes", counted: 0 },
    { where: "a hook", limit: "holds for all routes", counted: 0 },
    // Not every library throws an error.
    { where: "a hook", limit: "the route names", counted: 5, thrown: "stopped" },
  ])(
    "counts $counted of 5 when each sender leaves and the signal stops $where, at a limit that $limit",
    async ({ where, limit, counted, thrown }) => {
      const { limiter, left } = limitSignIns(5);
      const isNamed = limit === "the route names";
      const app = new TestApp(connection);
      await app.app.register(limiter, isNamed ? {} : { signIns: byAddress });
      let begun = 0;
      const check = async (request: FastifyRequest) => {
        begun += 1;
        const { signal } = limiter.held(request) as { signal: AbortSignal };
        await once(signal, "abort");
        throw thrown ?? signal.reason;
      };
      const mark = isNamed ? limiter.route({ signIns: byAddress }) : {};
      if (where === "a hook") app.app.addHook("preHandler", check);
      app.app.get("/", mark, where === "a hook" ? async () => "in" : check);
      await app.listen();
      for (let i = 1; i <= 5; i++) {
        const leaves = await app.send("/");
        await until(() => begun === i);
        await leaves.leave();
        await settle();
      }
      expect(await left()).toBe(5 - counted);
      const next = await app.send("/");
      await settle();
      expect(begun).toBe(isNamed ? 5 : 6);
      await next.leave();
    },
  );

  it("counts nothing when the signal stops a search that names only its rate, beside a limit on failures for all routes", async () => {
    const { limits } = watchLimits({ badTokens: failures(1, quarter), searches: rate(9, quarter) });
    const limiter = fastifyLimiter(limits, { failed });
    const app = new TestApp(connection);
    await app.app.register(limiter, { badTokens: byAddress });
    let begun = 0;
    app.app.get("/", limiter.route({ searches: byAddress }), async (request) => {
      begun += 1;
      const { signal } = limiter.held(request) as { signal: AbortSignal };
      if (begun === 1) await once(signal, "abort");
      signal.throwIfAborted();
      return "found";
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => begun === 1);
    await leaves.leave();
    await settle();
    expect((await app.ask("/")).status).toBe(200);
  });

  it("counts as what the app answered when the route runs without its sender, and throws", async () => {
    const { limiter, left } = limitSignIns(5);
    const app = new TestApp(connection);
    await app.app.register(limiter);
    const work = new Work();
    const mark = limiter.route({ signIns: byAddress }, { runWhenCallerLeft: true });
    app.app.get("/", mark, async () => {
      await work.run();
      throw new Error("the database is away");
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => work.open === 1);
    await leaves.leave();
    work.end();
    await settle();
    expect(await left()).toBe(5);
  });

  it("counts as what the app answered when its handler threw before its sender left", async () => {
    const { limiter, left } = limitSignIns(5);
    const app = new TestApp(connection);
    await app.app.register(limiter);
    const hook = new Work();
    app.app.addHook("onSend", async () => void (await hook.run()));
    app.app.get("/", limiter.route({ signIns: byAddress }), async () => {
      throw new Error("the database is away");
    });
    await app.listen();
    const leaves = await app.send("/");
    await until(() => hook.open === 1);
    await leaves.leave();
    hook.end();
    await settle();
    expect(await left()).toBe(5);
  });

  it.each<{ way: string; answer: (reply: FastifyReply) => unknown }>([
    { way: "returned nothing", answer: () => undefined },
    { way: "waits for it", answer: (reply) => reply },
    {
      way: "threw, and the error handler keeps silent",
      answer: () => {
        throw new Error("stopped");
      },
    },
  ])(
    "counts as failed when its sender has left and no answer ever comes, from a handler that $way",
    async ({ answer }) => {
      const { limiter, left, codes } = limitSignIns(5);
      const app = new TestApp(connection);
      app.app.setErrorHandler(() => undefined);
      await app.app.register(limiter, { signIns: byAddress });
      const work = new Work();
      app.app.get("/", (_request, reply) => {
        void work.run().then(() => reply.send("in"));
        return answer(reply);
      });
      await app.listen();
      const leaves = await app.send("/");
      await until(() => work.open === 1);
      await leaves.leave();
      await pass(30 * SECOND);
      expect(codes()).toEqual(["WORK_END_NOT_SEEN"]);
      // Too late to change anything.
      work.end();
      await settle();
      expect(await left()).toBe(4);
    },
  );

  it.each([
    { stands: "above", limit: "of all routes" },
    { stands: "below", limit: "of all routes" },
    { stands: "below", limit: "of its own" },
  ])(
    "was none when its sender leaves in the middle of the body, which a route $stands the limiter with a limit $limit reads itself",
    async ({ stands, limit }) => {
      const { limits } = watchLimits({ signIns: failures(1, quarter) });
      const app = new TestApp(connection);
      const limiter = fastifyLimiter(limits, { failed: () => true });
      const isOwn = limit === "of its own";
      if (stands === "below") await app.app.register(limiter, isOwn ? {} : { signIns: byAddress });
      app.app.addContentTypeParser("text/own", (_request, body, done) => {
        body.on("data", () => undefined);
        body.on("end", () => done(null, "x"));
        body.on("error", isOwn ? done : () => undefined);
      });
      app.app.post("/", isOwn ? limiter.route({ signIns: byAddress }) : {}, async () => "in");
      if (stands === "above") await app.app.register(limiter, { signIns: byAddress });
      await app.listen();
      const leaves = await app.send("/", { method: "POST", type: "text/own" });
      leaves.body.write("a");
      await settle();
      await leaves.leave();
      expect((await app.ask("/", { method: "POST", body: { a: 1 } })).status).toBe(200);
      expect((await app.ask("/", { method: "POST", body: { a: 1 } })).status).toBe(429);
    },
  );

  it("holds its place for a second while its body arrives, and counts all the same when it fails later", async () => {
    const { limiter, left, codes } = limitSignIns(1);
    const app = new TestApp(connection);
    let checked = 0;
    await app.app.register(limiter);
    app.app.addContentTypeParser("text/signed", { parseAs: "string" }, async () => {
      checked += 1;
      throw Object.assign(new Error("wrong signature"), { statusCode: 401 });
    });
    app.app.post("/", limiter.route({ signIns: byAddress }), async () => "in");
    await app.listen();
    const slow = await app.send("/", { method: "POST", type: "text/signed" });
    slow.body.write("a");
    await settle();
    expect(await left()).toBe(0);
    await pass(SECOND);
    expect(await left()).toBe(1);
    slow.body.end("b");
    expect((await slow.read()).status).toBe(401);
    await until(async () => (await left()) === 0);
    expect((await app.ask("/", { method: "POST" })).status).toBe(429);
    expect(checked).toBe(1);
    expect(codes()).toEqual([]);
  });

  it("holds its place as long as the check takes, also when the password came in a body", async () => {
    const { limiter, left } = limitSignIns(5);
    const app = new TestApp(connection);
    await app.app.register(limiter);
    const check = new Work();
    app.app.post("/", limiter.route({ signIns: byAddress }), async (_request, reply) => {
      await check.run();
      return reply.code(401).send("no");
    });
    await app.listen();
    const asking = { method: "POST", body: { password: "wrong" } };
    const all = await Promise.all(Array.from({ length: 5 }, () => app.send("/", asking)));
    await until(() => check.open === 5);
    await pass(2 * SECOND);
    await settle();
    const oneTooMany = await app.send("/", asking);
    await settle();
    expect(check.begun).toBe(5);
    check.end();
    await Promise.all(all.map((sent) => sent.read()));
    expect((await oneTooMany.read()).status).toBe(429);
    expect(await left()).toBe(0);
  });

  it("counts once when a hook refuses it while its body takes its time, and its sender leaves", async () => {
    const { limiter, left } = limitSignIns(5);
    const app = new TestApp(connection);
    await app.app.register(limiter);
    const check = new Work();
    app.app.addHook("preParsing", async (_request, reply) => {
      await check.run();
      return reply.code(401).send("no");
    });
    app.app.post("/", limiter.route({ signIns: byAddress }), async () => "in");
    await app.listen();
    const slow = await app.send("/", { method: "POST", type: "application/json" });
    slow.body.write("{");
    await until(() => check.open === 1);
    await pass(2 * SECOND);
    check.end();
    await slow.answer;
    await slow.leave();
    expect(await left()).toBe(4);
  });

  it("is judged by the answer that its sender would have got, once a slow hook behind it is through, also when its handler returns no promise", async () => {
    const { limiter, left } = limitSignIns(5);
    const app = new TestApp(connection);
    await app.app.register(limiter);
    const hook = new Work();
    app.app.addHook("onSend", async () => void (await hook.run()));
    app.app.get("/", limiter.route({ signIns: byAddress }), (request, reply) => {
      reply.code(isRight(request) ? 200 : 401).send("x");
    });
    await app.listen();
    for (const { password } of rights) {
      const leaves = await app.send("/", withPassword(password));
      await until(() => hook.open === 1);
      await leaves.leave();
      expect(await left()).toBe(4);
      hook.end();
      await settle();
      expect(await left()).toBe(password === "right" ? 5 : 4);
    }
  });

  it.each(["preSerialization", "onSend"] as const)(
    "is judged by what a slow %s hook makes of an answer that its handler sends after its sender has left, without returning it",
    async (at) => {
      const { limiter, left } = limitSignIns(5);
      const app = new TestApp(connection);
      await app.app.register(limiter);
      const work = new Work();
      const hook = new Work();
      app.app.addHook(at as "onSend", async (request, reply) => {
        await hook.run();
        if (!isRight(request)) reply.code(401);
      });
      app.app.get("/", limiter.route({ signIns: byAddress }), async (_request, reply) => {
        await work.run();
        reply.send({ ok: true });
      });
      await app.listen();
      for (const { password } of rights) {
        const leaves = await app.send("/", withPassword(password));
        await until(() => work.open === 1);
        await leaves.leave();
        work.end();
        await until(() => hook.open === 1);
        await settle();
        expect(await left()).toBe(4);
        hook.end();
        await settle();
        expect(await left()).toBe(password === "right" ? 5 : 4);
      }
    },
  );

  it.each(SLOW_REFUSALS)(
    "is judged by what its sender would have got from a hook that $refuses, behind $behind that is slow, also when it leaves before that",
    async ({ add }) => {
      const { limiter, left } = limitSignIns(5);
      const app = new TestApp(connection);
      await app.app.register(limiter, { signIns: byAddress });
      const slow = new Work();
      add(app.app, slow);
      app.app.get("/", async () => "in");
      await app.listen();
      for (const { password } of rights) {
        const leaves = await app.send("/", withPassword(password));
        await until(() => slow.open === 1);
        await leaves.leave();
        await settle();
        expect(await left()).toBe(4);
        slow.end();
        await settle();
        expect(await left()).toBe(password === "right" ? 5 : 4);
      }
    },
  );

  it.each(rights)(
    "keeps its place while a hook checks its $password password, for longer than an answer may take",
    async ({ password }) => {
      const { limiter, left, codes } = limitSignIns(5);
      const app = new TestApp(connection);
      await app.app.register(limiter);
      const check = new Work();
      app.app.addHook("preHandler", async (request, reply) => {
        await check.run();
        if (!isRight(request)) reply.code(401).send("no");
      });
      app.app.get("/", limiter.route({ signIns: byAddress }), async () => "in");
      await app.listen();
      const leaves = await app.send("/", withPassword(password));
      await until(() => check.open === 1);
      await leaves.leave();
      await pass(60 * SECOND);
      expect(await left()).toBe(4);
      check.end();
      await settle();
      expect(await left()).toBe(password === "right" ? 5 : 4);
      expect(codes()).toEqual([]);
    },
  );

  it.each<{ way: string; end: (work: Work) => unknown; says: string[] }>([
    {
      way: "throws",
      end: async (work) => {
        await work.run();
        throw new Error("stopped");
      },
      says: [],
    },
    { way: "returns nothing at once", end: (work) => void work.run(), says: ["WORK_END_NOT_SEEN"] },
  ])(
    "counts as failed when its sender leaves a handler that took the answer over and $way",
    async ({ end, says }) => {
      const { limiter, left, codes } = limitSignIns(5);
      const app = new TestApp(connection);
      await app.app.register(limiter, { signIns: byAddress });
      const work = new Work();
      app.app.get("/", (_request, reply) => {
        reply.hijack();
        return end(work);
      });
      await app.listen();
      const leaves = await app.send("/");
      await until(() => work.open === 1);
      await leaves.leave();
      work.end();
      await settle();
      await pass(31 * SECOND);
      expect(await left()).toBe(4);
      expect(codes()).toEqual(says);
    },
  );

  const attempt = (call: () => unknown) => {
    try {
      call();
    } catch {}
  };
  const writeRaw = (status: number) => (reply: FastifyReply) => {
    reply.hijack();
    reply.raw.writeHead(status);
    reply.raw.end();
  };
  const endings = [
    { ending: "writes a 401 by itself", answer: writeRaw(401), result: "counts as failed" },
    { ending: "writes a 200 by itself", answer: writeRaw(200), result: "doesn't count" },
    { ending: "answers nothing", answer: () => undefined, result: "doesn't count" },
    {
      ending: "writes a 401 by itself and then a 500",
      answer: (reply: FastifyReply) => {
        writeRaw(401)(reply);
        // Over HTTP/1.1, Node throws at the second one.
        attempt(() => reply.raw.writeHead(500));
      },
      result: "counts as failed",
    },
  ];
  const leaveOpen = {
    ending: "takes the answer over and leaves it open",
    answer: (reply: FastifyReply) => void reply.hijack(),
    where: "handler",
  };
  it.each([
    ...endings.map((each) => ({ ...each, where: "handler", limit: "its route" })),
    ...endings.map((each) => ({ ...each, where: "handler", limit: "all routes" })),
    ...endings.map((each) => ({ ...each, where: "hook", limit: "its route" })),
    { ...leaveOpen, limit: "its route", result: "counts as failed" },
    { ...leaveOpen, limit: "all routes", result: "doesn't count" },
    {
      ending: "writes a 200 by itself and leaves the answer open",
      answer: (reply: FastifyReply) => {
        reply.hijack();
        reply.raw.writeHead(200);
      },
      where: "handler",
      limit: "its route",
      result: "doesn't count",
    },
  ])(
    "$result at a limit for $limit when its sender has left and its $where $ending",
    async ({ answer, result, where, limit }) => {
      const isNamed = limit === "its route";
      const { limiter, left } = limitSignIns(5);
      const app = new TestApp(connection);
      await app.app.register(limiter, isNamed ? {} : { signIns: byAddress });
      const check = new Work();
      const judge = async (_request: FastifyRequest, reply: FastifyReply) => {
        await check.run();
        answer(reply);
      };
      const mark = isNamed ? limiter.route({ signIns: byAddress }) : {};
      if (where === "hook") app.app.get("/", { ...mark, preHandler: judge }, async () => "in");
      else app.app.get("/", mark, judge);
      await app.listen();
      const leaves = await app.send("/");
      await until(() => check.open === 1);
      await leaves.leave();
      check.end();
      await settle();
      await pass(31 * SECOND);
      expect(await left()).toBe(result === "counts as failed" ? 4 : 5);
    },
  );

  it("counts when the parser of its body refuses it after its sender has left", async () => {
    const { limiter, left } = limitSignIns(5);
    const app = new TestApp(connection);
    await app.app.register(limiter);
    const check = new Work();
    app.app.addContentTypeParser("text/signed", { parseAs: "string" }, async () => {
      await check.run();
      throw Object.assign(new Error("wrong signature"), { statusCode: 401 });
    });
    app.app.post("/", limiter.route({ signIns: byAddress }), async () => "in");
    await app.listen();
    const leaves = await app.send("/", { method: "POST", type: "text/signed" });
    leaves.body.end("a guess");
    await until(() => check.open === 1);
    await leaves.leave();
    check.end();
    await settle();
    expect(await left()).toBe(4);
  });

  it("that ends unseen, since its sender left, doesn't hide a `failed` that never fits", async () => {
    const { limiter, left, codes } = limitSignIns(5);
    const app = new TestApp(connection);
    await app.app.register(limiter);
    const check = new Work();
    const stopped = [check];
    app.app.post("/", limiter.route({ signIns: byAddress }), async (_request, reply) => {
      for (const one of stopped.splice(0)) {
        await one.run();
        throw new Error("stopped");
      }
      return reply.code(403).send("no");
    });
    await app.listen();
    const leaves = await app.send("/", { method: "POST" });
    await until(() => check.open === 1);
    await leaves.leave();
    check.end();
    await until(async () => (await left()) === 4);
    for (let i = 0; i < 20; i++) expect((await app.ask("/", { method: "POST" })).status).toBe(403);
    expect(codes()).toEqual(["FAILURE_NOT_SEEN"]);
  });

  it.each([
    {
      what: "isn't reported as one without a limit when its sender leaves and a hook then throws",
      says: [],
      check: async (_reply: FastifyReply, hook: Work) => {
        await hook.run();
        throw new Error("the query was stopped");
      },
    },
    {
      what: "is reported as one without a limit when its sender has seen the 401 of a hook and leaves",
      says: ["FAILURE_NOT_LIMITED"],
      check: async (reply: FastifyReply, hook: Work) => {
        const rows = async function* () {
          yield "no";
          await hook.run();
        };
        return reply.code(401).send(Readable.from(rows()));
      },
    },
  ])("counts as failed, and $what", async ({ says, check }) => {
    const { limits, codes } = watchLimits({
      signIns: failures(5, quarter),
      perAccount: failures(5, quarter),
    });
    const limiter = fastifyLimiter(limits, { failed });
    const app = new TestApp(connection);
    const hook = new Work();
    await app.app.register(limiter);
    app.app.addHook("onRequest", (_request, reply) => check(reply, hook));
    const callers = { signIns: byAddress, perAccount: beforeHandler(() => "ada") };
    app.app.get("/", limiter.route(callers), async () => "in");
    await app.listen();
    const leaves = await app.send("/");
    await until(() => hook.open === 1);
    await leaves.leave();
    hook.end();
    await until(async () => (await limits.inspect({ signIns: me })).signIns?.left === 4);
    await settle();
    expect(codes()).toEqual(says);
  });

  describe.each<{ way: string; check: (request: FastifyRequest, reply: FastifyReply) => boolean }>([
    {
      way: "a middleware that answers by itself",
      check: ({ headers }, { raw }) => {
        if (headers["x-password"] === "right") return true;
        raw.statusCode = 401;
        raw.end();
        return false;
      },
    },
    {
      way: "a hook that takes the answer over",
      check: ({ headers }, reply) => {
        if (headers["x-password"] === "right") return true;
        reply.hijack();
        reply.raw.writeHead(401);
        reply.raw.end();
        return false;
      },
    },
  ])("checked by $way", ({ check }) => {
    it.each([
      { stands: "below", reach: 5, says: [] },
      { stands: "above", reach: 12, says: ["FAILURE_NOT_LIMITED"] },
    ])(
      "is limited, or reported when that stands $stands the limiter",
      async ({ stands, reach, says }) => {
        const { limiter, codes } = limitSignIns(5);
        const app = new TestApp(connection);
        let checked = 0;
        const addCheck = () =>
          app.app.addHook("onRequest", (request, reply, done) => {
            checked += 1;
            if (check(request, reply)) done();
          });
        if (stands === "above") addCheck();
        await app.app.register(limiter, { signIns: byAddress });
        if (stands === "below") addCheck();
        app.app.get("/", async () => "in");
        await app.listen();
        for (let i = 0; i < 6; i++)
          expect((await app.ask("/", withPassword("right"))).status).toBe(200);
        checked = 0;
        for (let i = 0; i < 12; i++) await app.ask("/", withPassword("wrong"));
        expect(checked).toBe(reach);
        expect(codes()).toEqual(says);
      },
    );
  });
});

describeEachFastify("a sign-in, with $version", ({ fastify }) => {
  const askTimes = async (app: FastifyInstance, times: number, asking: object = {}) => {
    const all: number[] = [];
    for (let i = 0; i < times; i++)
      all.push((await app.inject({ method: "POST", url: "/", ...asking })).statusCode);
    return all;
  };

  it.each<{ way: string; refuse: (reply: FastifyReply) => unknown }>([
    { way: "answers with 401", refuse: (reply) => reply.code(401).send("no") },
    {
      way: "throws a 401",
      refuse: () => {
        throw Object.assign(new Error("no"), { statusCode: 401 });
      },
    },
    { way: "returns a 401", refuse: () => Object.assign(new Error("no"), { statusCode: 401 }) },
  ])("fails when the handler $way", async ({ refuse }) => {
    const { limiter } = limitSignIns(1);
    const app = fastify();
    await app.register(limiter, { signIns: byAddress });
    app.post("/", async (_request, reply) => refuse(reply));
    expect(await askTimes(app, 2)).toEqual([401, 429]);
  });

  describe.each(["onRequest", "preParsing", "preValidation", "preHandler"] as const)(
    "checked in a hook of its route at %s",
    (hook) => {
      it.each([
        { what: "without a body", asking: {} },
        { what: "with a body", asking: { payload: { a: 1 } } },
      ])("reaches the check 5 times $what, and leaves nothing taken", async ({ asking }) => {
        const { limits, codes } = watchLimits({
          signIns: failures(5, quarter),
          open: concurrency(50),
        });
        const limiter = fastifyLimiter(limits, { failed });
        const app = fastify();
        await app.register(limiter, { open: byAddress });
        let checked = 0;
        const check = async (_request: FastifyRequest, reply: FastifyReply) => {
          checked += 1;
          return reply.code(401).send("no");
        };
        const mark = limiter.route({ signIns: byAddress });
        app.post("/", { ...mark, [hook]: check }, async () => "in");
        await askTimes(app, 20, asking);
        expect(checked).toBe(5);
        expect((await limits.inspect({ open: me })).open?.left).toBe(50);
        expect(codes()).toEqual([]);
      });
    },
  );

  it.each<{ names: string; signIns: (request: FastifyRequest) => string }>([
    { names: "whoever is in the body", signIns: ({ body }) => (body as { email: string }).email },
    {
      names: "a promise that rejects",
      signIns: (async () => {
        throw new Error("no database");
      }) as never,
    },
  ])(
    "checked in a hook before its limit is asked isn't limited, and that is reported with what to do, also when the function names $names",
    async ({ signIns }) => {
      const { limiter, notices } = limitSignIns(1);
      const app = fastify();
      await app.register(limiter);
      const mark = limiter.route({ signIns: beforeHandler(signIns) });
      const preHandler = async (_request: FastifyRequest, reply: FastifyReply) =>
        reply.code(401).send("no");
      app.post("/", { ...mark, preHandler }, async () => "in");
      expect(await askTimes(app, 3, { payload: { email: "ada" } })).toEqual([401, 401, 401]);
      expect(notices).toMatchObject([
        {
          code: "FAILURE_NOT_LIMITED",
          limit: "signIns",
          route: "POST /",
          message: expect.stringContaining("Name a caller that is known on arrival"),
        },
      ]);
    },
  );

  it("with a body that Fastify itself refuses isn't reported as one that a hook refused", async () => {
    const { limits, codes } = watchLimits({ signIns: failures(5, quarter) });
    const limiter = fastifyLimiter(limits, {
      failed: (_request, reply) => reply.statusCode >= 400,
    });
    const app = fastify();
    await app.register(limiter);
    app.post("/", limiter.route({ signIns: beforeHandler(byAddress) }), async () => "in");
    const headers = { "content-type": "application/json" };
    expect(await askTimes(app, 1, { headers, payload: "{" })).toEqual([400]);
    expect(codes()).toEqual([]);
  });

  it.each([
    { stands: "below", reach: 5, says: [] },
    { stands: "above", reach: 20, says: ["FAILURE_NOT_LIMITED"] },
  ])(
    "checked by a hook $stands the limiter is limited or reported, beside a limit for each user, and routes that are left out report nothing",
    async ({ stands, reach, says }) => {
      const { limits, codes } = watchLimits({
        signIns: failures(5, quarter),
        perUser: rate(100, { minutes: 1 }),
      });
      const limiter = fastifyLimiter(limits, { failed });
      const app = fastify();
      const users = new WeakMap<FastifyRequest, string>();
      let checked = 0;
      const addCheck = () =>
        app.addHook("onRequest", async (request, reply) => {
          checked += 1;
          if (!isRight(request)) return reply.code(401).send("no");
          users.set(request, "ada");
          return undefined;
        });
      if (stands === "above") addCheck();
      await app.register(limiter, {
        signIns: byAddress,
        perUser: beforeHandler((request) => users.get(request) ?? ""),
      });
      if (stands === "below") addCheck();
      app.post("/", async () => "in");
      app.post("/skipped", limiter.route({ signIns: () => skip }), async () => "in");
      app.post("/none", limiter.skip, async () => "in");
      expect(await askTimes(app, 1, { url: "/skipped" })).toEqual([401]);
      expect(await askTimes(app, 1, { url: "/none" })).toEqual([401]);
      expect(await askTimes(app, 1, withPassword("right"))).toEqual([200]);
      expect(codes()).toEqual([]);
      checked = 0;
      await askTimes(app, 20, withPassword("wrong"));
      expect(checked).toBe(reach);
      expect(codes()).toEqual(says);
      expect((await limits.inspect({ perUser: "ada" })).perUser?.left).toBe(99);
    },
  );

  it.each([
    { says: "nothing", verdict: () => undefined },
    { says: "a promise that rejects", verdict: () => Promise.reject(new Error("no database")) },
  ])(
    "is judged once, for all limits together, and when `failed` answers $says, it counts as failed and that is reported",
    async ({ verdict }) => {
      const { limits, codes } = watchLimits({
        perAddress: failures(5, quarter),
        perEmail: failures(5, quarter),
      });
      let judged = 0;
      const limiter = fastifyLimiter(limits, {
        failed: () => {
          judged += 1;
          return verdict() as unknown as boolean;
        },
      });
      const app = fastify();
      await app.register(limiter, { perAddress: byAddress });
      const perEmail = beforeHandler(({ body }) => (body as { email: string }).email);
      app.post("/", limiter.route({ perEmail }), async () => "in");
      await askTimes(app, 1, { payload: { email: "ada" } });
      expect(judged).toBe(1);
      expect(await limits.inspect({ perAddress: me, perEmail: "ada" })).toMatchObject({
        perAddress: { left: 4 },
        perEmail: { left: 4 },
      });
      expect(codes()).toEqual(["CALLBACK_FAILED"]);
    },
  );

  it("was none when another limit or another limiter refused it first", async () => {
    const { limits } = watchLimits({
      signIns: failures(5, quarter),
      perCaller: rate(1, { minutes: 1 }),
    });
    const others = watchLimits({ more: rate(2, { minutes: 1 }) });
    const app = fastify();
    const isError = (_request: FastifyRequest, reply: FastifyReply) => reply.statusCode >= 400;
    await app.register(fastifyLimiter(limits, { failed: isError }), {
      signIns: byAddress,
      perCaller: ({ url }) => url,
    });
    await app.register(fastifyLimiter(others.limits), { more: byAddress });
    app.post("/:any", async () => "in");
    expect(await askTimes(app, 2, { url: "/a" })).toEqual([200, 429]);
    expect(await askTimes(app, 1, { url: "/b" })).toEqual([200]);
    expect(await askTimes(app, 1, { url: "/c" })).toEqual([429]);
    expect((await limits.inspect({ signIns: me })).signIns?.left).toBe(5);
  });

  it("behind one address with others: typos keep out one person, and guesses at many names stay limited", async () => {
    const { limits } = watchLimits({
      perAddress: failures(20, quarter),
      perPerson: failures(5, quarter),
    });
    const limiter = fastifyLimiter(limits, { failed });
    const app = fastify();
    await app.register(limiter);
    const perPerson = beforeHandler(({ body }) => (body as { email: string }).email);
    app.post("/", limiter.route({ perAddress: byAddress, perPerson }), async (request, reply) =>
      isRight(request) ? "in" : reply.code(401).send("no"),
    );
    const as = (email: string, password: string) => ({
      payload: { email },
      ...withPassword(password),
    });
    expect(await askTimes(app, 6, as("ada", "typo"))).toEqual([401, 401, 401, 401, 401, 429]);
    expect(await askTimes(app, 1, as("ada", "right"))).toEqual([429]);
    expect(await askTimes(app, 1, as("bob", "right"))).toEqual([200]);
    for (let i = 0; i < 15; i++)
      expect(await askTimes(app, 1, as(`name ${i}`, "guess"))).toEqual([401]);
    expect(await askTimes(app, 1, as("bob", "right"))).toEqual([429]);
  });

  describe("with answers that `failed` calls no failure", () => {
    type Answer = (request: FastifyRequest, reply: FastifyReply) => unknown;

    const refuseWith = (status: number) => async (_request: FastifyRequest, reply: FastifyReply) =>
      reply.code(status).send("no");

    interface Login {
      /** Besides the limit on failures. */
      readonly callers?: { readonly nobody?: typeof byAddress };
      readonly mark?: { readonly runWhenCallerLeft?: boolean };
      readonly route?: Omit<RouteShorthandOptions, "config">;
      readonly answer?: Answer;
    }

    async function open({ callers, mark = {}, route, answer = async () => "in" }: Login) {
      const { limits, notices, codes } = watchLimits({
        signIns: failures(5, quarter),
        nobody: rate(0, quarter),
      });
      const limiter = fastifyLimiter(limits, { failed });
      const app = fastify();
      await app.register(limiter);
      app.post(
        "/",
        { ...limiter.route({ signIns: byAddress, ...callers }, mark), ...route },
        answer,
      );
      return { app, notices, codes };
    }

    it.each<{ how: string; login: Login }>([
      { how: "its handler", login: { answer: refuseWith(403) } },
      { how: "a hook of its route", login: { route: { preHandler: refuseWith(403) } } },
      {
        how: "an error",
        login: {
          answer: () => {
            throw Object.assign(new Error("no"), { statusCode: 403 });
          },
        },
      },
      {
        how: "a handler that sets another status behind its reply",
        login: {
          answer: async (_request, reply) => {
            setImmediate(() => reply.code(403).send("no"));
            await reply;
            void reply.code(200);
          },
        },
      },
      {
        how: "a handler that runs without its caller too",
        login: { answer: refuseWith(403), mark: { runWhenCallerLeft: true } },
      },
    ])("reports the 20th refusal by $how, with what to do", async ({ login }) => {
      const { app, notices } = await open(login);
      expect(await askTimes(app, 19)).toEqual(Array(19).fill(403));
      expect(notices).toEqual([]);
      await askTimes(app, 1);
      expect(notices).toMatchObject([
        {
          code: "FAILURE_NOT_SEEN",
          limit: "signIns",
          route: "POST /",
          message: expect.stringMatching(
            /this route has refused 20 attempts with 403, and `failed` called none of them a failure\..* `\(request, reply\) => reply\.statusCode === 403`$/,
          ),
        },
      ]);
    });

    it("names every status, and proposes the one that says no to a person", async () => {
      const statuses = [404, 403, 400];
      const { app, notices } = await open({
        answer: (_request, reply) => {
          const status = statuses.shift() ?? 400;
          return reply.code(status).send("no");
        },
      });
      await askTimes(app, 20);
      expect(notices).toMatchObject([
        { message: expect.stringMatching(/with 400, 403 and 404, .* === 403`$/) },
      ]);
    });

    it.each<{ what: string; status: number; login?: Login; asking?: object }>([
      { what: "right passwords", status: 200 },
      {
        what: "broken JSON",
        status: 400,
        asking: { payload: "{", headers: { "content-type": "application/json" } },
      },
      {
        what: "an empty body that should be JSON",
        status: 400,
        asking: { headers: { "content-type": "application/json", "content-length": "0" } },
      },
      {
        what: "a body that is too large",
        status: 413,
        login: { route: { bodyLimit: 10 } },
        asking: { payload: { email: "ada@example.com" } },
      },
      {
        what: "a type of body that Fastify doesn't know",
        status: 415,
        asking: { payload: "<a/>", headers: { "content-type": "text/xml" } },
      },
      {
        what: "a body that the schema refuses",
        status: 400,
        login: { route: { schema: { body: { type: "object", required: ["email"] } } } },
        asking: { payload: {} },
      },
      {
        what: "a body that a validator of the app refuses with an error of its own",
        status: 400,
        login: {
          route: {
            schema: { body: {} },
            validatorCompiler: () => () => ({
              error: Object.assign(new Error("no email"), { code: "NO_EMAIL" }),
            }),
          },
        },
        asking: { payload: {} },
      },
      {
        what: "a refusal by another package that limits",
        status: 429,
        login: { route: { preHandler: refuseWith(429) } },
      },
      {
        what: "a refusal by another limit",
        status: 403,
        login: { callers: { nobody: byAddress } },
      },
    ])("says nothing about $what", async ({ status, login = {}, asking }) => {
      const { app, codes } = await open(login);
      expect(new Set(await askTimes(app, 40, asking))).toEqual(new Set([status]));
      expect(codes()).toEqual([]);
    });

    it.each([undefined, null, "no"])(
      "leaves %j that the app throws to its own hooks",
      async (thrown) => {
        const { app } = await open({
          answer: async () => {
            throw thrown;
          },
        });
        const heard: unknown[] = [];
        app.addHook("onError", async (_request, _reply, error) => void heard.push(error));
        await askTimes(app, 1);
        expect(heard).toEqual([thrown]);
      },
    );

    it("says nothing once an attempt has failed, whatever is refused afterwards", async () => {
      const { app, codes } = await open({
        answer: (request, reply) => reply.code(isRight(request) ? 400 : 401).send("no"),
      });
      await askTimes(app, 1, withPassword("wrong"));
      await askTimes(app, 40, withPassword("right"));
      expect(codes()).toEqual([]);
    });

    it("says nothing where the limit holds for all routes, since those refuse for many reasons", async () => {
      const { limiter, codes } = limitSignIns(5);
      const app = fastify();
      await app.register(limiter, { signIns: byAddress });
      app.post("/", refuseWith(404));
      await askTimes(app, 40);
      expect(codes()).toEqual([]);
    });
  });
});
