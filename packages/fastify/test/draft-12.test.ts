import type { FastifyInstance, FastifyRequest } from "fastify";
import { concurrency, Every, everyone, failures, OverLimit, quota } from "limitwell";
import { describe, expect, it } from "vitest";
import { beforeHandler, fastifyLimiter, HeaderStyle } from "../src/index.ts";
import { DAY, moveTimeByHand, pass, SECOND } from "./moved-time.ts";
import { readList } from "./read-list.ts";
import { SlowStore } from "./slow-store.ts";
import { byAddress, describeEachWay, watchLimits } from "./test-app.ts";

moveTimeByHand();

const minute = { minutes: 1 } as const;
const draft = { headers: HeaderStyle.DRAFT_12 } as const;
const ok = async () => "x";

/** What an answer says, with both headers read as strictly as the standards want them. */
async function ask(app: FastifyInstance, url = "/") {
  const { statusCode: status, headers, json } = await app.inject(url);
  const { ratelimit: left, "ratelimit-policy": allowed } = headers as Record<string, string>;
  const retryAfter = headers["retry-after"] === undefined ? 0 : Number(headers["retry-after"]);
  return {
    status,
    retryAfter,
    allowed: allowed === undefined ? undefined : readList(allowed),
    left: left === undefined ? undefined : readList(left),
    limit: () => json().limit as string,
  };
}

describe("the parser of these tests", () => {
  it.each([
    'a";q=1',
    '"a";q=1.5',
    '"a";q=1,',
    '"a";Q=1',
    '"é";q=1',
    '"a" ;q=1',
    '"a";q=1;q=2',
    "a b",
  ])("refuses %s", (header) => {
    expect(() => readList(header)).toThrow();
  });
});

describeEachWay("the standard headers, on $way with $version", ({ fastify, rate }) => {
  it("name every rate and quota that decides and counts requests, and nothing else, the same with every answer", async () => {
    const { limits } = watchLimits({
      perUser: rate(5, minute),
      burst: rate(60, { hours: 1 }, { burst: 10 }),
      daily: quota(100, Every.DAY),
      monthly: quota(1000, Every.MONTH),
      money: quota(500, Every.DAY, { counts: "cents" }),
      watched: rate(1, minute, { overLimit: OverLimit.LOG_ONLY }),
      whole: quota(9000, Every.MONTH),
      tries: failures(50, minute),
      open: concurrency(9),
    });
    const app = fastify();
    const limiter = fastifyLimiter(limits, { ...draft, failed: () => false });
    await app.register(limiter);
    const all = {
      perUser: byAddress,
      burst: byAddress,
      daily: byAddress,
      monthly: byAddress,
      money: byAddress,
      watched: byAddress,
    };
    const mark = limiter.route(
      { ...all, tries: byAddress, open: byAddress, whole: () => everyone },
      { cost: { cents: 1 } },
    );
    app.get("/", mark, ok);
    const refusedBy = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const { status, allowed, left, retryAfter, limit } = await ask(app);
      expect(allowed).toEqual([
        { name: "perUser", q: 5, w: 60 },
        { name: "burst", q: 60, w: 3600 },
        { name: "daily", q: 100, w: 86_400 },
        { name: "monthly", q: 1000 },
      ]);
      const isIn = status === 200;
      expect(left?.map(({ name }) => name)).toEqual(
        isIn ? ["perUser", "burst", "daily", "monthly"] : [limit()],
      );
      // Whoever comes back when `RateLimit` says so would come before `Retry-After`.
      expect(isIn || Number(left?.[0]?.["w"]) <= retryAfter).toBe(true);
      if (!isIn) refusedBy.add(limit());
      await pass(7 * SECOND);
    }
    expect([...refusedBy]).toEqual(["perUser", "burst"]);
  });

  it.each([
    { what: "a rate", api: rate(7, minute), rounds: 3, startsAt: 0 },
    { what: "a rate at a pace", api: rate(30, minute, { burst: 4 }), rounds: 3, startsAt: 0 },
    { what: "a quota", api: quota(20, Every.DAY), rounds: 1, startsAt: DAY - 40 * SECOND },
  ])(
    "promise what is true at $what: what is left gets in, the next one doesn't, and it does after `Retry-After`",
    async ({ api, rounds, startsAt }) => {
      await pass(startsAt);
      const { limits } = watchLimits({ api });
      const app = fastify();
      await app.register(fastifyLimiter(limits, draft), { api: byAddress });
      app.get("/", ok);
      for (let round = 0; round < rounds; round++) {
        await pass(round * 3100);
        const { left } = await ask(app);
        for (let i = 0; i < Number(left?.[0]?.["a"]); i++)
          expect((await ask(app)).status).toBe(200);
        const refused = await ask(app);
        expect(refused).toMatchObject({ status: 429, left: [{ name: "api", a: 0 }] });
        await pass(refused.retryAfter * SECOND);
      }
      expect((await ask(app)).status).toBe(200);
    },
  );

  it("offer no large rest for the last second of a month", async () => {
    const { limits } = watchLimits({ month: quota(1_000_000, Every.MONTH) });
    const app = fastify();
    await app.register(fastifyLimiter(limits, draft), { month: byAddress });
    app.get("/", ok);
    await pass(31 * DAY - SECOND);
    expect((await ask(app)).left).toEqual([{ name: "month", a: 999_999, w: 2_678_398 }]);
  });

  it("are missing on a redirect, which a client has to follow", async () => {
    const { limits } = watchLimits({ api: rate(7, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits, draft), { api: byAddress });
    app.get("/away", async (_request, reply) => reply.redirect("/"));
    app.get("/", ok);
    const nothing = { allowed: undefined, left: undefined };
    expect(await ask(app, "/away")).toMatchObject({ status: 302, ...nothing });
    expect((await ask(app)).left).toEqual([{ name: "api", a: 5, w: 60 }]);
  });

  it("say what is allowed also while the store is away, but not what is left", async () => {
    const store = new SlowStore();
    const { limits } = watchLimits({ api: rate(7, minute) }, { store });
    const app = fastify();
    await app.register(fastifyLimiter(limits, draft), { api: byAddress });
    app.get("/", ok);
    store.isAway = true;
    const allowed = [{ name: "api", q: 7, w: 60 }];
    expect(await ask(app)).toMatchObject({ status: 200, allowed, left: undefined });
  });

  it("show no other limit's rest beside a refusal by failures or by a limit for everybody", async () => {
    const { limits } = watchLimits({
      api: rate(70, minute),
      tries: failures(1, minute),
      whole: rate(1, minute),
    });
    const app = fastify();
    const limiter = fastifyLimiter(limits, { ...draft, failed: () => true });
    await app.register(limiter, { api: byAddress });
    app.get("/sign-in", limiter.route({ tries: byAddress }), ok);
    app.get("/whole", limiter.route({ whole: () => everyone }), ok);
    const allowed = [{ name: "api", q: 70, w: 60 }];
    for (const url of ["/sign-in", "/whole"]) {
      expect(await ask(app, url)).toMatchObject({ status: 200, allowed });
      expect(await ask(app, url)).toMatchObject({ status: 429, allowed, left: undefined });
    }
  });

  it("show the limits of every limiter and of every moment they are asked at, whatever the last one has to show", async () => {
    const { limits } = watchLimits({ perUser: rate(100, minute), late: rate(50, minute) });
    const others = watchLimits({
      open: concurrency(5),
      month: quota(9, Every.MONTH),
      // The other limiter calls an attempt what this one calls a rate.
      perUser: failures(1, minute),
    });
    const limiter = fastifyLimiter(limits, draft);
    const failed = ({ url }: FastifyRequest) => url === "/fails";
    const anotherLimiter = fastifyLimiter(others.limits, { ...draft, failed });
    const app = fastify();
    await app.register(limiter, { perUser: byAddress });
    await app.register(anotherLimiter);
    app.get("/open", anotherLimiter.route({ open: byAddress }), ok);
    app.get("/month", anotherLimiter.route({ month: byAddress }), ok);
    app.get("/late", limiter.route({ late: beforeHandler(byAddress) }), ok);
    app.get("/fails", anotherLimiter.route({ perUser: byAddress }), ok);
    const names = async (url: string) => {
      const { allowed, left } = await ask(app, url);
      return [allowed, left].map((all) => all?.map(({ name }) => name));
    };
    expect(await names("/open")).toEqual([["perUser"], ["perUser"]]);
    expect(await names("/month")).toEqual([
      ["perUser", "month"],
      ["perUser", "month"],
    ]);
    expect(await names("/late")).toEqual([
      ["perUser", "late"],
      ["perUser", "late"],
    ]);
    expect(await names("/fails")).toEqual([["perUser"], ["perUser"]]);
    expect(await names("/fails")).toEqual([["perUser"], undefined]);
  });

  it.each([
    { headers: HeaderStyle.DRAFT_12, shown: [undefined, '"api";a=6;w=60'] },
    { headers: Object.values(HeaderStyle), shown: ["7", '"api";a=6;w=60'] },
    { headers: true, shown: ["7", undefined] },
    { headers: false, shown: [undefined, undefined] },
  ])("stand beside the older ones or alone, as asked for: $headers", async ({ headers, shown }) => {
    const { limits } = watchLimits({ api: rate(7, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits, { headers }), { api: byAddress });
    app.get("/", ok);
    const answer = await app.inject("/");
    expect([answer.headers["x-ratelimit-limit"], answer.headers["ratelimit"]]).toEqual(shown);
  });

  it("stop the app at the start when two names are one and the same there, also of two limiters", async () => {
    const one = watchLimits({ api: rate(1, minute), Api: quota(1, Every.DAY) });
    await expect(fastify().register(fastifyLimiter(one.limits, draft))).rejects.toThrow(
      /^The limits "api" and "Api" are one and the same in the header RateLimit.*Rename one of them$/,
    );
    const [first, second] = [{ api: rate(1, minute) }, { API: rate(1, minute) }].map(
      (map) => watchLimits(map).limits,
    );
    const [app, below] = [fastify(), fastify()];
    const twins =
      /"api" and "API".*Rename one of them, or switch these headers off at one of the two limiters$/;
    await app.register(fastifyLimiter(first as NonNullable<typeof first>, draft));
    await expect(
      app.register(fastifyLimiter(second as NonNullable<typeof second>, draft)),
    ).rejects.toThrow(twins);
    await below.register(async (scope) => {
      await scope.register(fastifyLimiter(second as NonNullable<typeof second>, draft));
    });
    await below.register(fastifyLimiter(first as NonNullable<typeof first>, draft));
    await expect(below.ready()).rejects.toThrow(twins);
  });

  it("don't mind two names that never meet in them", async () => {
    const { limits } = watchLimits({
      api: rate(1, minute),
      Api: concurrency(1),
      API: rate(1, minute, { counts: "tokens" }),
    });
    const others = watchLimits({ api: rate(1, minute) });
    const limiter = fastifyLimiter(limits, draft);
    const app = fastify();
    await app.register(fastifyLimiter(others.limits, { headers: true }), { api: byAddress });
    await app.register(limiter, { api: byAddress });
    await app.register(async (scope) => {
      await scope.register(limiter, { Api: byAddress });
      scope.get("/", ok);
    });
    expect((await ask(app)).left).toEqual([{ name: "api", a: 0, w: 60 }]);
  });
});
