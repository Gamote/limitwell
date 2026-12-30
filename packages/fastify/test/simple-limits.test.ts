import { PassThrough, pipeline, Readable } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  concurrency,
  Every,
  failures,
  type Held,
  memory,
  NoticeCode,
  OverLimit,
  quota,
  type Refused,
  rate,
} from "limitwell";
import { describe, expect, it } from "vitest";
import { beforeHandler, fastifyLimiter, HeaderStyle } from "../src/index.ts";
import { MINUTE, moveTimeByHand, pass, SECOND, settle, until } from "./moved-time.ts";
import { SlowStore } from "./slow-store.ts";
import {
  type Asking,
  byAddress,
  describeEachConnection,
  describeEachFastify,
  describeEachWay,
  me,
  TestApp,
  WAYS,
  watchLimits,
} from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

const minute = { minutes: 1 } as const;
const ok = async () => "x";

describeEachWay("limits that only count requests, on $way with $version", ({ fastify, rate }) => {
  it.each(["the app", "the limiter"])(
    "refuse who is still being asked about when %s closes, and no handler runs",
    async (what) => {
      const store = new SlowStore();
      const { limits } = watchLimits({ perCaller: rate(5, minute) }, { store });
      const work = new Work();
      const app = fastify();
      await app.register(fastifyLimiter(limits), { perCaller: byAddress });
      app.get("/", work.run);
      await app.ready();
      store.answersAfterMs = 50;
      const asked = app.inject("/");
      await until(() => store.asked === 1);
      const closed = what === "the app" ? app.close() : limits.close({ within: { seconds: 20 } });
      await settle();
      // The answer, and then the count that is given back.
      await pass(2 * 50);
      expect((await asked).json()).toMatchObject({ statusCode: 503, reason: "CLOSING" });
      expect(work.begun).toBe(0);
      await pass(SECOND);
      await closed;
    },
  );

  it.each(WAYS)(
    "tell an observer of no end, since they hold nothing, and a route with open work does, on $way",
    async ({ rate }) => {
      const ended: (readonly string[])[] = [];
      const { limits } = watchLimits(
        { perCaller: rate(5, minute), open: concurrency(5) },
        { observe: [{ ended: (work) => void ended.push(work.limits) }] },
      );
      const app = fastify();
      const limiter = fastifyLimiter(limits);
      await app.register(limiter, { perCaller: byAddress });
      app.get("/", ok);
      app.get("/export", limiter.route({ open: byAddress }), ok);
      await app.inject("/");
      expect(ended).toEqual([]);
      await app.inject("/export");
      expect(ended).toEqual([["perCaller", "open"]]);
    },
  );

  it("let everybody in who comes while the app closes, if the app itself still answers them", async () => {
    const store = new SlowStore();
    const { limits } = watchLimits({ perCaller: rate(5, minute) }, { store });
    const [hook, work] = [new Work(), new Work()];
    const app = fastify();
    app.addHook("onRequest", hook.run);
    await app.register(fastifyLimiter(limits), { perCaller: byAddress });
    app.get("/", work.run);
    const asked = app.inject("/");
    await until(() => hook.open === 1);
    const closed = app.close();
    await settle();
    store.answersAfterMs = 50;
    hook.end();
    await until(() => store.asked === 1);
    await pass(50);
    await until(() => work.open === 1);
    work.end();
    expect((await asked).statusCode).toBe(200);
    await closed;
  });

  it("say what they hold at every limit, also at one that is asked right before the handler", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute), perUser: rate(3, minute) });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter, { perCaller: byAddress, perUser: beforeHandler(() => "ada") });
    app.get("/", async (request) => limiter.held(request)?.limits);
    expect((await app.inject("/")).json()).toMatchObject({
      perCaller: { left: 4 },
      perUser: { left: 2 },
    });
  });

  it.each(["onRequest", "preHandler", "the handler", "onSend", "onResponse"])(
    "say what they hold to an app that asks first in %s, report a cost that nothing counts, and an observer hears of no end",
    async (place) => {
      const ended: number[] = [];
      const { limits, notices } = watchLimits(
        { perCaller: rate(5, minute) },
        { observe: [{ ended: ({ heldMs }) => void ended.push(heldMs) }] },
      );
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter, { perCaller: byAddress });
      const told: unknown[] = [];
      const ask = (request: FastifyRequest) => {
        const held = limiter.held(request);
        told.push([held?.limits.perCaller?.left, held?.signal.aborted]);
        (held as Held | undefined)?.setCost({ tokens: 5 });
      };
      if (place !== "the handler")
        app.addHook(place as "onRequest", (request, _reply, ...rest) => {
          ask(request);
          (rest.at(-1) as () => void)();
        });
      app.get("/", async (request) => {
        if (place === "the handler") ask(request);
        await new Promise((resolve) => setTimeout(resolve, 40));
        return "x";
      });
      const answer = app.inject("/");
      await settle();
      await pass(40);
      await answer;
      await settle();
      expect(told).toEqual([[4, false]]);
      expect(ended).toEqual([]);
      expect(notices).toMatchObject([{ code: "COST_UNUSABLE", route: "GET /" }]);
    },
  );

  it.each(WAYS)(
    "are no open work any more when a hook has answered and the app asks long afterwards, on $way",
    async ({ rate }) => {
      const { limits } = watchLimits({ perCaller: rate(5, minute) });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter, { perCaller: byAddress });
      const requests: FastifyRequest[] = [];
      app.addHook("preHandler", (request, reply) => {
        requests.push(request);
        reply.send("x");
      });
      app.get("/", ok);
      await app.inject("/");
      await pass(SECOND);
      for (const request of requests) limiter.held(request);
      let isClosed = false;
      void limits.close({ within: { minutes: 1 } }).then(() => {
        isClosed = true;
      });
      await pass(SECOND);
      expect(isClosed).toBe(true);
    },
  );

  it("put no function on a request that keeps it in memory until a full collection of the garbage", async () => {
    setFlagsFromString("--allow-natives-syntax");
    const isYoung: (one: unknown) => boolean = runInNewContext("(one) => %InYoungGeneration(one)");
    const findOld = async (app: FastifyInstance) => {
      app.get("/", async (request: FastifyRequest, reply: FastifyReply) =>
        Object.entries({ ...request.raw, ...reply.raw, ...reply })
          .filter(([, one]) => typeof one === "function" && !isYoung(one))
          .map(([name]) => name),
      );
      return (await app.inject("/")).json();
    };
    const { limits } = watchLimits({ perCaller: rate(5, minute) });
    const limited = fastify();
    await limited.register(fastifyLimiter(limits), { perCaller: byAddress });
    expect(await findOld(limited)).toEqual(await findOld(fastify()));
  });
});

describeEachFastify("a function for the size that fails, with $version", ({ fastify }) => {
  it.each([
    { what: "memory", open: () => memory() },
    { what: "another store", open: () => new SlowStore() },
  ])(
    "runs once for each request, also when the headers name every limit, and is told with its route, by $what",
    async ({ open }) => {
      let runs = 0;
      const size = () => {
        runs += 1;
        throw new Error("no plan");
      };
      const { limits, notices } = watchLimits(
        { perUser: rate(size, minute, { fallback: 3 }) },
        { store: open() },
      );
      const app = fastify();
      const limiter = fastifyLimiter(limits, { headers: [HeaderStyle.DRAFT_12] });
      await app.register(limiter);
      app.get("/things", limiter.route({ perUser: () => "ada" }), ok);
      const { headers } = await app.inject("/things");
      expect(headers["ratelimit-policy"]).toBe('"perUser";q=3;w=60');
      expect(runs).toBe(1);
      expect(notices).toMatchObject([
        { code: NoticeCode.SIZE_UNUSABLE, limit: "perUser", route: "GET /things" },
      ]);
    },
  );
});

describe("methods of ours on a reply", () => {
  const nobody = () => undefined;
  const waits = { overLimit: { waitUpTo: { seconds: 1 } } };
  const watched = ["end", "destroy"];

  it.each([
    { what: "a rate", asks: { rate: byAddress }, changed: [] },
    { what: "a size for each caller", asks: { sized: byAddress }, changed: [] },
    { what: "a block", asks: { blocks: byAddress }, changed: [] },
    { what: "a quota", asks: { quota: byAddress }, changed: [] },
    { what: "a limit that only watches", asks: { watches: byAddress }, changed: [] },
    { what: "a caller without a name", asks: { rate: nobody }, changed: [] },
    { what: "a cost", asks: { tokens: byAddress, rate: byAddress }, changed: [] },
    {
      what: "a cost right before the handler",
      asks: { rate: byAddress, tokens: beforeHandler(byAddress) },
      changed: [],
    },
    {
      what: "a cost before another limit is asked",
      asks: { tokens: byAddress, rate: beforeHandler(byAddress) },
      changed: watched,
    },
    { what: "a rate where one may wait", asks: { waits: byAddress }, changed: watched },
    { what: "a place", asks: { open: byAddress }, changed: watched },
    { what: "an attempt", asks: { tries: byAddress }, changed: [...watched, "writeHead"] },
  ])("are there only when something is held, as with $what", async ({ asks, changed }) => {
    const { limits } = watchLimits({
      rate: rate(5, minute),
      sized: rate(() => 5, minute, { fallback: 5 }),
      blocks: rate(5, minute, { block: { for: minute } }),
      quota: quota(5, Every.DAY),
      watches: rate(5, minute, { overLimit: OverLimit.LOG_ONLY }),
      tokens: rate(5, minute, { counts: "tokens" }),
      waits: rate(5, minute, waits),
      open: concurrency(5, waits),
      tries: failures(5, minute),
    });
    const limiter = fastifyLimiter(limits, { failed: () => false });
    const app = fastify();
    await app.register(limiter, asks as never);
    const listMethods = async (_request: FastifyRequest, reply: FastifyReply) =>
      [reply, reply.raw].flatMap((one) =>
        Object.entries(one)
          .filter(([, value]) => typeof value === "function")
          .map(([name]) => name),
      );
    app.get("/limited", listMethods);
    app.get("/free", { ...limiter.skip }, listMethods);
    const before = (await app.inject("/free")).json();
    const now: string[] = (await app.inject("/limited")).json();
    expect(now.filter((name) => !before.includes(name)).sort()).toEqual([...changed].sort());
  });

  it("give back what those of Node do", async () => {
    const { limits } = watchLimits({ tries: failures(5, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits, { failed: () => false }), { tries: byAddress });
    app.get("/", (_request, reply) => {
      reply.hijack();
      const given = reply.raw.writeHead(200);
      reply.raw.end(given === reply.raw ? "the answer" : "something else");
    });
    expect((await app.inject("/")).body).toBe("the answer");
  });

  it("stand there once, however many requests come", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits), { perCaller: byAddress });
    const seen = new Set<unknown>();
    app.get("/", async (_request, { send, then }) => void seen.add(send).add(then));
    for (let i = 0; i < 3; i++) await app.inject("/");
    expect(seen.size).toBe(2);
  });

  it("aren't on those of another app in the same process", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute) });
    const seen: unknown[] = [];
    const see = async (_request: FastifyRequest, { send, then }: FastifyReply) =>
      void seen.push(send, then);
    const other = fastify();
    other.get("/", see);
    await other.inject("/");
    const limited = fastify();
    await limited.register(fastifyLimiter(limits), { perCaller: byAddress });
    limited.get("/", see);
    await limited.inject("/");
    await other.inject("/");
    const [send, then, ourSend, ourThen, ...later] = seen;
    expect(later).toEqual([send, then]);
    expect([ourSend === send, ourThen === then]).toEqual([false, false]);
  });
});

describeEachFastify("a caller who signs in after the check, with $version", ({ fastify }) => {
  it("is looked for in the first 100 requests of a route, and in every 101st after them", async () => {
    const { limits, codes } = watchLimits({ perUser: rate(1000, minute) });
    const users = new WeakMap<FastifyRequest, string>();
    const app = fastify();
    await app.register(fastifyLimiter(limits), {
      perUser: (request) => users.get(request) ?? "a guest",
    });
    let begun = 0;
    app.addHook("preHandler", async (request) => {
      begun += 1;
      if (begun > 101) users.set(request, "ada");
    });
    app.get("/", ok);
    while (begun < 201) await app.inject("/");
    expect(codes()).toEqual([]);
    await app.inject("/");
    expect(codes()).toEqual(["CALLER_KNOWN_LATER"]);
  });
});

const forever = new Promise<never>(() => undefined);
const LEAVES_AFTER_MS = 50;
/** The caller has left, and an answer may still come, or never. */
const GIVEN_UP_AFTER_MS = LEAVES_AFTER_MS + 30 * SECOND;

/** Where an app can keep a request waiting. */
const WAITS: readonly {
  readonly what: string;
  readonly asks?: Asking;
  readonly add: (app: FastifyInstance) => unknown;
  readonly endsAfterMs: number;
}[] = [
  {
    what: "a hook",
    add: (app) => app.get("/", { preHandler: () => forever }, ok),
    endsAfterMs: LEAVES_AFTER_MS,
  },
  {
    what: "its body",
    asks: { method: "POST", type: "application/json" },
    add: (app) => app.post("/", ok),
    endsAfterMs: LEAVES_AFTER_MS,
  },
  {
    what: "the handler",
    add: (app) => app.get("/", () => new Promise((resolve) => setTimeout(resolve, 200, "x"))),
    endsAfterMs: 200,
  },
  {
    what: "a handler that answers nobody",
    add: (app) => app.get("/", () => undefined),
    endsAfterMs: GIVEN_UP_AFTER_MS,
  },
  {
    what: "a handler that waits for the reply",
    add: (app) => app.get("/", async (_request, reply) => void (await reply)),
    endsAfterMs: GIVEN_UP_AFTER_MS,
  },
  {
    what: "a handler that took the answer over",
    // Fastify sends nothing of what it gives back, and nothing tells when the app has written its answer.
    add: (app) =>
      app.get("/", async (_request, reply) => {
        reply.hijack();
        return "x";
      }),
    endsAfterMs: LEAVES_AFTER_MS,
  },
  {
    what: "a hook behind the answer",
    add: (app) => app.get("/", { onSend: () => forever }, ok),
    endsAfterMs: GIVEN_UP_AFTER_MS,
  },
  {
    what: "an error handler",
    add: (app) => {
      app.setErrorHandler(() => undefined);
      app.get("/", async () => Promise.reject(new Error("broken")));
    },
    endsAfterMs: GIVEN_UP_AFTER_MS,
  },
];

/** Both ways in which an app can take a body. */
const PARSERS: readonly {
  readonly parser: string;
  readonly add: (app: FastifyInstance, parse: () => Promise<string>) => unknown;
}[] = [
  {
    parser: "a parser that gets it as a whole",
    add: (app, parse) => app.addContentTypeParser("text/csv", { parseAs: "string" }, parse),
  },
  {
    parser: "a parser that reads it by itself",
    add: (app, parse) => app.addContentTypeParser("text/csv", parse),
  },
];

describeEachConnection(
  "limits that only count requests, over $protocol with $version",
  (connection) => {
    it.each(WAYS)(
      "give the count of a caller back who left before the store answered, and neither a handler nor `refuse` runs, on $way",
      async ({ rate }) => {
        const store = new SlowStore();
        const { limits } = watchLimits({ perCaller: rate(5, minute) }, { store });
        const work = new Work();
        const refused: Refused[] = [];
        const app = new TestApp(connection);
        const refuse = (one: Refused) => void refused.push(one);
        await app.app.register(fastifyLimiter(limits, { refuse }), { perCaller: byAddress });
        app.app.get("/", work.run);
        await app.listen();
        store.answersAfterMs = 50;
        const leaves = await app.send("/");
        await until(() => store.asked === 1);
        await leaves.leave();
        await pass(50);
        await settle();
        store.answersAfterMs = 0;
        expect(work.begun).toBe(0);
        expect(refused).toEqual([]);
        expect((await limits.inspect({ perCaller: me })).perCaller?.left).toBe(5);
      },
    );

    it.each(WAYS)(
      "leave the answer to the app when the caller leaves before it, and nothing else is sent, on $way",
      async ({ rate }) => {
        const { limits } = watchLimits({ perCaller: rate(5, minute) });
        const app = new TestApp(connection);
        await app.app.register(fastifyLimiter(limits), { perCaller: byAddress });
        const sent: unknown[] = [];
        app.app.addHook("onSend", async (_request, _reply, payload) => {
          sent.push(payload);
        });
        const work = new Work();
        app.app.post("/", async (_request, reply) => {
          void work.run().then((text) => reply.send(text));
          return reply;
        });
        await app.listen();
        // Without a body that was read, Node says that such a request was broken off.
        const leaves = await app.send("/", { method: "POST", body: { a: 1 } });
        await until(() => work.open === 1);
        await leaves.leave();
        expect(sent).toEqual([]);
        work.end();
        await settle();
        expect(sent).toEqual(["done"]);
      },
    );

    it("don't say that a caller has left who got the whole answer, to an app that asks only afterwards", async () => {
      const { limits } = watchLimits({ perCaller: rate(5, minute) });
      const limiter = fastifyLimiter(limits);
      const app = new TestApp(connection);
      await app.app.register(limiter, { perCaller: byAddress });
      const requests: FastifyRequest[] = [];
      app.app.get("/", async (request) => {
        requests.push(request);
        return "x";
      });
      await app.listen();
      await app.ask("/");
      await settle();
      expect(requests.map((request) => limiter.held(request)?.signal.aborted)).toEqual([false]);
    });

    // Over HTTP/2, a body that broke off ends like a whole one.
    it.each(WAYS.flatMap((way) => PARSERS.map((parser) => ({ ...way, ...parser }))))(
      "keep half a body from $parser when the caller leaves during a hook before it, on $way",
      async ({ rate, add }) => {
        const { limits } = watchLimits({ perCaller: rate(5, minute) });
        const [hook, parser, handler] = [new Work(), new Work(), new Work()];
        const app = new TestApp(connection);
        await app.app.register(fastifyLimiter(limits), { perCaller: byAddress });
        // As a hook does that unpacks the body.
        app.app.addHook("preParsing", async (_request, _reply, payload) => {
          const unpacked = payload.pipe(new PassThrough());
          await hook.run();
          return unpacked;
        });
        add(app.app, parser.run);
        app.app.post("/", handler.run);
        await app.listen();
        const leaves = await app.send("/", { method: "POST", type: "text/csv" });
        leaves.body.write("half of");
        await until(() => hook.open === 1);
        await leaves.leave();
        hook.end();
        await settle();
        expect(parser.begun).toBe(0);
        expect(handler.begun).toBe(0);
      },
    );

    it.each(WAYS.flatMap((way) => WAITS.map((wait) => ({ ...way, ...wait }))))(
      "end at the right moment for whoever asks what they hold, when the caller leaves during $what, on $way",
      async ({ rate, asks, add, endsAfterMs }) => {
        const { limits } = watchLimits({ perCaller: rate(5, minute) });
        const limiter = fastifyLimiter(limits);
        const app = new TestApp(connection);
        await app.app.register(limiter, { perCaller: byAddress });
        app.app.addHook("onRequest", (request, _reply, done) => {
          limiter.held(request);
          done();
        });
        add(app.app);
        await app.listen();
        const leaves = await app.send("/", asks);
        await settle();
        const startedAt = performance.now();
        let endedAfterMs = Number.NaN;
        void limits.close({ within: { minutes: 1 } }).then(() => {
          endedAfterMs = performance.now() - startedAt;
        });
        await pass(LEAVES_AFTER_MS);
        await leaves.leave();
        await pass(MINUTE);
        // It looks every 20 ms whether everything has ended.
        expect(Math.abs(endedAfterMs - endsAfterMs)).toBeLessThanOrEqual(20);
      },
    );
  },
);

/** Pieces that come one after the other for as long as somebody reads them. */
const endless = () =>
  new Readable({
    read() {
      setTimeout(() => this.push("piece "), 10);
    },
  });

const breaksAfter30Ms = () => {
  const stream = endless();
  setTimeout(() => stream.destroy(new Error("broke")), 30);
  return stream;
};

const later = (reply: FastifyReply, send: () => unknown) => {
  setTimeout(send, 60);
  return reply;
};

/** An app may ask at any time what a request holds, also when nothing was watched until then. */
const ASKED_LATE: readonly {
  readonly handler: string;
  readonly answer: (reply: FastifyReply) => unknown;
  readonly hookTakesMs?: number;
  /** What a hook sends in place of the answer. */
  readonly hookSends?: () => unknown;
  /** One before the answer, and then one behind it. */
  readonly hooksFail?: boolean;
  /** The app adds its route before the limiter, which never sees it. */
  readonly isRouteFirst?: boolean;
  readonly asksAfterMs: number;
  /** Absent for a caller who stays and reads the answer. */
  readonly leavesAfterMs: number | undefined;
  readonly endsAfterMs: number;
  /** What the signal says at the end. Absent when the app asks after the work, since nothing is left to stop then. */
  readonly isAborted?: boolean;
}[] = [
  {
    handler: "gives back the reply with a stream",
    answer: async (reply) => reply.send(endless()),
    asksAfterMs: 15,
    leavesAfterMs: 30,
    endsAfterMs: 30,
    isAborted: true,
  },
  {
    handler: "gives back the reply with a stream",
    answer: async (reply) => reply.send(endless()),
    asksAfterMs: 45,
    leavesAfterMs: 30,
    endsAfterMs: 45,
    isAborted: true,
  },
  {
    handler: "gives back the reply and answers later",
    answer: async (reply) => later(reply, () => reply.send("x")),
    asksAfterMs: 15,
    leavesAfterMs: 30,
    endsAfterMs: 60,
    isAborted: true,
  },
  {
    handler: "gives back the reply and answers later",
    answer: async (reply) => later(reply, () => reply.send("x")),
    asksAfterMs: 45,
    leavesAfterMs: 30,
    endsAfterMs: 60,
    isAborted: true,
  },
  {
    handler: "gives back the reply and answers later",
    answer: async (reply) => later(reply, () => reply.send("x")),
    asksAfterMs: 15,
    leavesAfterMs: undefined,
    endsAfterMs: 60,
    isAborted: false,
  },
  {
    handler: "gives back a value later",
    answer: () => new Promise((give) => setTimeout(give, 60, "x")),
    asksAfterMs: 45,
    leavesAfterMs: 30,
    endsAfterMs: 60,
    isAborted: true,
  },
  {
    handler: "gives back a value later, and two hooks fail one after the other",
    answer: () => new Promise((give) => setTimeout(give, 60, {})),
    hooksFail: true,
    asksAfterMs: 75,
    leavesAfterMs: 30,
    endsAfterMs: 75,
  },
  {
    handler: "gives back a value at once",
    answer: () => "x",
    asksAfterMs: 45,
    leavesAfterMs: undefined,
    endsAfterMs: 45,
  },
  {
    handler: "answers and ends, with a hook of 100 ms behind the answer",
    answer: async (reply) => void reply.send("x"),
    hookTakesMs: 100,
    asksAfterMs: 15,
    leavesAfterMs: 30,
    endsAfterMs: 100,
    isAborted: true,
  },
  {
    handler: "gives back the reply with a stream that breaks after 30 ms",
    answer: async (reply) => reply.send(breaksAfter30Ms()),
    asksAfterMs: 45,
    leavesAfterMs: undefined,
    endsAfterMs: 45,
    isAborted: false,
  },
  {
    handler: "gives back a web stream that breaks after 30 ms",
    answer: async () => Readable.toWeb(breaksAfter30Ms()),
    asksAfterMs: 45,
    leavesAfterMs: undefined,
    endsAfterMs: 45,
    isAborted: false,
  },
  {
    handler: "gives back a stream that breaks after 30 ms, on a route from before the limiter",
    answer: async () => breaksAfter30Ms(),
    isRouteFirst: true,
    asksAfterMs: 45,
    leavesAfterMs: undefined,
    endsAfterMs: 45,
    isAborted: false,
  },
  {
    handler: "gives back a text, and a hook sends a stream in its place that breaks after 30 ms",
    answer: async () => "x",
    hookSends: breaksAfter30Ms,
    asksAfterMs: 45,
    leavesAfterMs: undefined,
    endsAfterMs: 45,
    isAborted: false,
  },
  {
    handler: "has written the answer itself, and then gives back a stream that nobody reads",
    answer: async (reply) => {
      reply.raw.end("x");
      return Readable.from(["x"]);
    },
    asksAfterMs: 45,
    leavesAfterMs: undefined,
    endsAfterMs: 45,
    isAborted: false,
  },
  {
    handler: "writes the answer itself, from a stream that breaks after 30 ms",
    answer: async (reply) => {
      reply.hijack();
      pipeline(breaksAfter30Ms(), reply.raw, () => undefined);
    },
    asksAfterMs: 15,
    leavesAfterMs: undefined,
    endsAfterMs: 30,
    isAborted: false,
  },
  {
    // Fastify may end this answer by itself once its caller has left.
    handler: "gives back a web `Response`",
    answer: async () => new Response(Readable.toWeb(endless()) as never),
    asksAfterMs: 45,
    leavesAfterMs: 30,
    endsAfterMs: 45,
    isAborted: true,
  },
];

describeEachConnection(
  "work that an app asks about when it has begun long ago, over $protocol with $version",
  (connection) => {
    it.each(WAYS.flatMap((way) => ASKED_LATE.map((late) => ({ ...way, ...late }))))(
      "ends after $endsAfterMs ms on $way, when its handler $handler, the app asks after $asksAfterMs ms and the caller leaves after $leavesAfterMs ms",
      async ({ rate, answer, hookTakesMs, hookSends, hooksFail, isRouteFirst, ...late }) => {
        const { asksAfterMs, leavesAfterMs, endsAfterMs, isAborted } = late;
        const { limits } = watchLimits({ perCaller: rate(5, minute) });
        const limiter = fastifyLimiter(limits);
        const app = new TestApp(connection);
        const requests: FastifyRequest[] = [];
        const addRoute = () =>
          app.app.get("/", (request, reply) => {
            requests.push(request);
            return answer(reply);
          });
        if (isRouteFirst) addRoute();
        await app.app.register(limiter, { perCaller: byAddress });
        if (hookTakesMs !== undefined)
          app.app.addHook("onSend", (_request, _reply, _payload, done) => {
            setTimeout(() => done(), hookTakesMs);
          });
        if (hookSends !== undefined) app.app.addHook("onSend", async () => hookSends());
        if (hooksFail) {
          const fail = async () => {
            throw new Error("no");
          };
          app.app.addHook("preSerialization", fail);
          app.app.addHook("onSend", fail);
        }
        if (!isRouteFirst) addRoute();
        await app.listen();
        const sent = await app.send("/");
        await until(() => requests.length === 1);
        const from = performance.now();
        const passUntil = async (ms: number) => {
          await pass(Math.max(0, from + ms - performance.now()));
          await settle();
        };
        const signals: (AbortSignal | undefined)[] = [];
        let endedAfterMs = Number.NaN;
        // It answers when no work is open any more, and looks every 20 ms.
        const ask = async () => {
          signals.push(...requests.map((request) => limiter.held(request)?.signal));
          void limits.close({ within: { seconds: 20 } }).then(() => {
            endedAfterMs = performance.now() - from;
          });
        };
        const acts = [{ at: asksAfterMs, act: ask }];
        if (leavesAfterMs === undefined) void sent.read().catch(() => undefined);
        else acts.push({ at: leavesAfterMs, act: sent.leave });
        for (const { at, act } of acts.sort((one, other) => one.at - other.at)) {
          await passUntil(at);
          await act();
          await settle();
        }
        // First whatever the connection has to say at that moment.
        for (const ms of [endsAfterMs, endsAfterMs + 20]) await passUntil(ms);
        expect(endedAfterMs).toBeGreaterThanOrEqual(endsAfterMs);
        expect(signals.map((signal) => signal?.aborted)).toEqual([
          isAborted ?? expect.any(Boolean),
        ]);
        await app.stop();
      },
    );

    it.each(WAYS)(
      "ends when the app asks two limiters first as it hears that the caller has left, on $way",
      async ({ rate }) => {
        const app = new TestApp(connection);
        const all = [1, 2].map(() => watchLimits({ perCaller: rate(5, minute) }).limits);
        const signals: (AbortSignal | undefined)[] = [];
        const limiters = all.map((limits) => fastifyLimiter(limits));
        for (const limiter of limiters) await app.app.register(limiter, { perCaller: byAddress });
        app.app.get("/", async (request, reply) => {
          request.raw.once("aborted", () => {
            for (const limiter of limiters) signals.push(limiter.held(request)?.signal);
          });
          return reply.send(endless());
        });
        await app.listen();
        const sent = await app.send("/");
        await pass(15);
        await sent.leave();
        await until(() => signals.length === 2);
        await settle();
        const closed = all.map((limits) => limits.close({ within: { minutes: 1 } }));
        let isClosed = false;
        void Promise.all(closed).then(() => {
          isClosed = true;
        });
        await pass(SECOND);
        expect(isClosed).toBe(true);
        expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
        await app.stop();
      },
    );
  },
);
