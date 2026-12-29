import type { FastifyReply, FastifyRequest } from "fastify";
import { concurrency, failures, type Refused, StoreDown } from "limitwell";
import { describe, expect, it } from "vitest";
import { beforeHandler, type FastifyLimiterOptions, fastifyLimiter } from "../src/index.ts";
import { moveTimeByHand, settle, until } from "./moved-time.ts";
import { SlowStore } from "./slow-store.ts";
import { byAddress, describeEachWay, me, Protocol, TestApp, watchLimits } from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

const minute = { minutes: 1 } as const;

type Refuse = (
  refused: Refused,
  request: FastifyRequest,
  reply: FastifyReply,
) => void | Promise<void>;

describeEachWay("a refusal, on $way with $version", (version) => {
  const { fastify, rate } = version;

  /** An app that has used up its one request a minute. */
  async function useUp(
    options: Omit<FastifyLimiterOptions<{ perCaller: ReturnType<typeof rate<1>> }>, "failed">,
  ) {
    const { limits, notices } = watchLimits({ perCaller: rate(1, minute) });
    const lines: string[] = [];
    const stream = { write: (line: string) => void lines.push(line) };
    const app = fastify({ logger: { level: "warn", stream } });
    const calls = { handler: 0, send: 0, errors: 0 };
    app.addHook("onSend", async () => {
      calls.send += 1;
      await settle();
    });
    app.setErrorHandler((error: Error, _request, reply) => {
      calls.errors += 1;
      reply.code(500).send(error.message);
    });
    await app.register(fastifyLimiter(limits, options), { perCaller: byAddress });
    app.get("/", async () => {
      calls.handler += 1;
      return "x";
    });
    await app.inject("/");
    Object.assign(calls, { handler: 0, send: 0 });
    return { app, calls, lines, notices };
  }

  it("names the limit, the reason and the time, and runs no handler", async () => {
    const { app, calls } = await useUp({});
    const answer = await app.inject("/");
    expect(answer.statusCode).toBe(429);
    expect(answer.json()).toEqual({
      statusCode: 429,
      error: "Too Many Requests",
      message: "Too many requests. Try again in 60 seconds",
      limit: "perCaller",
      reason: "OVER_LIMIT",
    });
    expect(answer.headers["retry-after"]).toMatch(/^\d+$/);
    expect(Number(answer.headers["retry-after"])).toBeGreaterThanOrEqual(60);
    expect(calls).toEqual({ handler: 0, send: 1, errors: 0 });
  });

  it("says what kind of limit it was, such as one on what runs at the same moment", async () => {
    const { limits } = watchLimits({ open: concurrency(1) });
    const app = fastify();
    await app.register(fastifyLimiter(limits), { open: byAddress });
    const work = new Work();
    app.get("/", work.run);
    const first = app.inject("/").then(({ statusCode }) => statusCode);
    await until(() => work.open === 1);
    const { message } = (await app.inject("/")).json();
    expect(message).toBe("Too many requests at the same time");
    work.end();
    expect(await first).toBe(200);
  });

  it("is told in the standard format for errors when the app wants it, and `refuse` goes before", async () => {
    const { app } = await useUp({ problemDetails: true });
    const answer = await app.inject("/");
    expect(answer.headers["content-type"]).toMatch(/^application\/problem\+json(;|$)/);
    expect(answer.json()).toEqual({
      type: "about:blank",
      title: "Too Many Requests",
      status: 429,
      detail: "Too many requests. Try again in 60 seconds",
      limit: "perCaller",
      reason: "OVER_LIMIT",
    });
    const own = await useUp({
      problemDetails: true,
      refuse: (_refused, _request, reply) => void reply.code(420).send("calm down"),
    });
    expect(await own.app.inject("/")).toMatchObject({ statusCode: 420, body: "calm down" });
  });

  it.each([{ problemDetails: false }, { problemDetails: true }])(
    "goes out as it is on a route with a schema for errors, and past a hook that wraps every answer, also as a standard error: $problemDetails",
    async (options) => {
      const { limits } = watchLimits({ perCaller: rate(1, minute) });
      const app = fastify();
      app.addHook("preSerialization", async (_request, _reply, payload) => ({ data: payload }));
      await app.register(fastifyLimiter(limits, options), { perCaller: byAddress });
      const response = {
        "4xx": {
          type: "object",
          required: ["code"],
          properties: { code: { type: "string" } },
        },
      };
      app.get("/", { schema: { response } }, async () => ({ fine: true }));
      expect((await app.inject("/")).json()).toEqual({ data: { fine: true } });
      const answer = await app.inject("/");
      expect(answer.statusCode).toBe(429);
      expect(answer.json()).toMatchObject({ limit: "perCaller", reason: "OVER_LIMIT" });
      const type = options.problemDetails ? "application/problem+json" : "application/json";
      expect(answer.headers["content-type"]).toMatch(`${type}; charset=utf-8`);
    },
  );

  it.each<{ what: string; status: number; reason: string; build: () => ReturnType<typeof setUp> }>([
    {
      what: "a limit that lets nobody through",
      status: 403,
      reason: "NEVER_FITS",
      build: () => setUp({ tokens: rate(0, minute, { counts: "tokens" }) }, { tokens: 1 }),
    },
    {
      what: "a cost above its limit",
      status: 413,
      reason: "NEVER_FITS",
      build: () => setUp({ tokens: rate(5, minute, { counts: "tokens" }) }, { tokens: 6 }),
    },
    {
      what: "a cost that is no number",
      status: 400,
      reason: "BAD_COST",
      build: () => setUp({ tokens: rate(5, minute, { counts: "tokens" }) }, { tokens: Number.NaN }),
    },
    {
      what: "a function for the cost that throws",
      status: 400,
      reason: "BAD_COST",
      build: () =>
        setUp({ tokens: rate(5, minute, { counts: "tokens" }) }, () => {
          throw new Error("no size");
        }),
    },
    {
      what: "a store that is away",
      status: 503,
      reason: "STORE_DOWN",
      build: () => {
        const store = new SlowStore();
        store.isAway = true;
        const whenStoreDown = StoreDown.REFUSE;
        return setUp(
          { tokens: rate(5, minute, { counts: "tokens", whenStoreDown }) },
          { tokens: 1 },
          store,
        );
      },
    },
  ])("is $status for $what, and the handler never runs", async ({ status, reason, build }) => {
    const { app, calls } = await build();
    const answer = await app.inject("/");
    expect(answer.statusCode).toBe(status);
    expect(answer.json()).toMatchObject({ limit: "tokens", reason });
    // Nobody can say when to come again, and a number would send clients back for nothing.
    expect(answer.headers).not.toHaveProperty("retry-after");
    expect(calls.handler).toBe(0);
  });

  it("doesn't speak of requests to somebody who has too few tokens left", async () => {
    const { app } = await setUp({ tokens: rate(5, minute, { counts: "tokens" }) }, { tokens: 3 });
    await app.inject("/");
    expect((await app.inject("/")).json()).toMatchObject({
      message: expect.stringMatching(
        /^Not enough is left for this request\. Try again in \d+ seconds$/,
      ),
    });
  });

  async function setUp(
    all: { tokens: ReturnType<typeof rate<number, "tokens">> },
    cost: { tokens: number } | (() => { tokens: number }),
    store?: SlowStore,
  ) {
    const { limits } = watchLimits(all, store === undefined ? {} : { store });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    const calls = { handler: 0 };
    await app.register(limiter);
    app.get("/", limiter.route({ tokens: byAddress }, { cost }), async () => {
      calls.handler += 1;
      return "x";
    });
    return { app, calls };
  }

  describe("written by the app", () => {
    it.each<{ way: string; refuse: Refuse }>([
      { way: "at once", refuse: (_refused, _request, reply) => void reply.code(420).send("no") },
      {
        way: "after a moment",
        refuse: async (_refused, _request, reply) => {
          await settle();
          reply.code(420).send("no");
        },
      },
      {
        way: "and awaited",
        refuse: async (_refused, _request, reply) => void (await reply.code(420).send("no")),
      },
      {
        way: "on the raw response",
        refuse: (_refused, _request, reply) => {
          reply.hijack();
          reply.raw.statusCode = 420;
          reply.raw.end("no");
        },
      },
      {
        way: "on the raw response, after `refuse` has returned",
        refuse: (_refused, _request, reply) => {
          reply.hijack();
          reply.raw.statusCode = 420;
          void settle().then(() => reply.raw.end("no"));
        },
      },
    ])("goes out once and as written, $way", async ({ way, refuse }) => {
      const { app, calls, lines } = await useUp({ refuse });
      expect(await app.inject("/")).toMatchObject({ statusCode: 420, body: "no" });
      await settle();
      expect(lines).toEqual([]);
      expect(calls).toEqual({
        handler: 0,
        send: way.startsWith("on the raw response") ? 0 : 1,
        errors: 0,
      });
    });

    it("learns the limit, the reason and the time", async () => {
      const told: Refused[] = [];
      const { app } = await useUp({ refuse: (refused) => void told.push(refused) });
      await app.inject("/");
      expect(told).toMatchObject([
        {
          reason: "OVER_LIMIT",
          limit: "perCaller",
          canRetry: true,
          retryAfterMs: expect.closeTo(60_000, -1),
        },
      ]);
    });

    it.each<{ way: string; refuse: Refuse }>([
      { way: "at once", refuse: () => undefined },
      { way: "after a moment", refuse: async () => settle() },
    ])("is ours when `refuse` returns $way without an answer", async ({ refuse }) => {
      const { app, calls, notices } = await useUp({ refuse });
      expect((await app.inject("/")).json()).toMatchObject({ statusCode: 429, limit: "perCaller" });
      expect(calls).toEqual({ handler: 0, send: 1, errors: 0 });
      expect(notices).toEqual([]);
    });

    it("is ours when `refuse` sends nothing for a request whose error the app has sent on to the address that leads nowhere", async () => {
      const { limits } = watchLimits({ perCaller: rate(1, minute) });
      const app = fastify();
      app.setErrorHandler((_error, _request, reply) => void reply.callNotFound());
      const limiter = fastifyLimiter(limits, { refuse: () => undefined });
      await app.register(limiter, { perCaller: beforeHandler(byAddress) });
      app.post("/", async () => "x");
      const ask = (payload: string) =>
        app.inject({
          method: "POST",
          url: "/",
          headers: { "content-type": "application/json" },
          payload,
        });
      expect((await ask("{}")).statusCode).toBe(200);
      expect((await ask("{ broken")).json()).toMatchObject({ statusCode: 429, limit: "perCaller" });
    });

    it("is ours when `refuse` only returns what it means to send, and that is reported", async () => {
      const refuse = (() => ({ my: "body" })) as unknown as Refuse;
      const { app, notices } = await useUp({ refuse });
      expect((await app.inject("/")).json()).toMatchObject({ statusCode: 429, limit: "perCaller" });
      expect(notices).toMatchObject([
        { code: "NOT_USED", message: expect.stringContaining("reply.send(...)") },
      ]);
    });

    it.each<{ way: string; refuse: Refuse }>([
      {
        way: "throws",
        refuse: () => {
          throw new Error("no template");
        },
      },
      { way: "rejects", refuse: () => Promise.reject(new Error("no template")) },
    ])("goes to the error handler of the app once when it $way", async ({ refuse }) => {
      const { app, calls } = await useUp({ refuse });
      expect(await app.inject("/")).toMatchObject({ statusCode: 500, body: "no template" });
      expect(calls).toEqual({ handler: 0, send: 1, errors: 1 });
    });

    it("lets nobody through when it rejects without an error", async () => {
      const { app, calls } = await useUp({ refuse: () => Promise.reject() });
      expect((await app.inject("/")).statusCode).toBe(500);
      expect(calls.handler).toBe(0);
    });
  });

  it("isn't written by the app for a caller who left while it waited for room", async () => {
    const { limits } = watchLimits({
      open: concurrency(1, { overLimit: { waitUpTo: { seconds: 10 } } }),
    });
    const told: Refused[] = [];
    const work = new Work();
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
    const refuse: Refuse = (refused) => void told.push(refused);
    await app.app.register(fastifyLimiter(limits, { refuse }), { open: byAddress });
    app.app.get("/", work.run);
    await app.listen();
    const first = await app.send("/");
    await until(() => work.open === 1);
    const leaves = await app.send("/");
    await settle();
    await leaves.leave();
    work.end();
    await first.read();
    expect(told).toEqual([]);
  });

  it("gives back what the request held already, also when `refuse` throws", async () => {
    const { limits } = watchLimits({
      signIns: failures(1, minute),
      open: concurrency(1),
      late: rate(1, minute),
    });
    const app = fastify();
    const limiter = fastifyLimiter(limits, {
      failed: (_request, reply) => reply.statusCode >= 400,
      refuse: () => {
        throw new Error("no template");
      },
    });
    await app.register(limiter, {
      signIns: byAddress,
      open: byAddress,
      late: beforeHandler(byAddress),
    });
    app.get("/", async () => "x");
    expect((await app.inject("/")).statusCode).toBe(200);
    expect((await app.inject("/")).statusCode).toBe(500);
    expect(await limits.inspect({ signIns: me, open: me })).toMatchObject({
      signIns: { left: 1 },
      open: { left: 1 },
    });
  });
});
