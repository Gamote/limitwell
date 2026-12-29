import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { concurrency, Every, everyone, failures, OverLimit, quota } from "limitwell";
import { expect, it } from "vitest";
import { beforeHandler, fastifyLimiter, HeaderStyle } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, until } from "./moved-time.ts";
import { SlowStore } from "./slow-store.ts";
import { byAddress, describeEachWay, watchLimits } from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

const minute = { minutes: 1 } as const;
const ok = async () => "x";
const NONE = [undefined, undefined, undefined];

/** The status, and then what the three headers say. */
async function ask(app: FastifyInstance, url = "/") {
  const { statusCode, headers } = await app.inject(url);
  const shown = ["limit", "remaining", "reset"].map((name) => headers[`x-ratelimit-${name}`]);
  return [statusCode, ...shown.map((text) => (text === undefined ? undefined : Number(text)))];
}

describeEachWay("the headers, on $way with $version", ({ fastify, rate }) => {
  it("stand on every answer: errors, streams, addresses that lead nowhere, and every refusal", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits, { headers: true }), { perCaller: byAddress });
    app.get("/", ok);
    app.get("/stream", async () => Readable.from(["x"]));
    app.get("/error", async () => {
      throw new Error("no database");
    });
    expect(await ask(app)).toEqual([200, 5, 4, 60]);
    expect(await ask(app, "/stream")).toEqual([200, 5, 3, 60]);
    expect(await ask(app, "/error")).toEqual([500, 5, 2, 60]);
    expect(await ask(app, "/nowhere")).toEqual([404, 5, 1, 60]);
    expect(await ask(app)).toEqual([200, 5, 0, 60]);
    expect(await ask(app)).toEqual([429, 5, 0, 60]);
    await pass(20 * SECOND);
    expect(await ask(app)).toEqual([429, 5, 0, 40]);
  });

  it.each([
    { headers: undefined, isShown: false },
    { headers: false, isShown: false },
    { headers: [], isShown: false },
    { headers: true, isShown: true },
    { headers: HeaderStyle.X_RATELIMIT, isShown: true },
    { headers: [HeaderStyle.X_RATELIMIT], isShown: true },
  ])("are shown only when asked for: $headers", async ({ headers, isShown }) => {
    const { limits } = watchLimits({ perCaller: rate(5, minute) });
    const app = fastify();
    const options = headers === undefined ? {} : { headers };
    await app.register(fastifyLimiter(limits, options), { perCaller: byAddress });
    app.get("/", ok);
    expect(await ask(app)).toEqual(isShown ? [200, 5, 4, 60] : [200, ...NONE]);
  });

  it("never speak of failures, of open work, or of a limit that only watches", async () => {
    const { limits } = watchLimits({
      signIns: failures(5, minute),
      open: concurrency(5),
      watched: rate(5, minute, { overLimit: OverLimit.LOG_ONLY }),
    });
    const app = fastify();
    const limiter = fastifyLimiter(limits, { headers: true, failed: () => false });
    await app.register(limiter, { signIns: byAddress, open: byAddress, watched: byAddress });
    app.get("/", ok);
    expect(await ask(app)).toEqual([200, ...NONE]);
  });

  it("never tell how much is left of a limit that everyone shares", async () => {
    const { limits } = watchLimits({ app: rate(10, minute), perCaller: rate(100, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits, { headers: true }), {
      app: () => everyone,
      perCaller: byAddress,
    });
    app.get("/", ok);
    expect(await ask(app)).toEqual([200, 100, 99, 60]);
    for (let i = 0; i < 9; i++) await ask(app);
    expect(await ask(app)).toEqual([429, ...NONE]);
  });

  it("speak of the rate or quota that is closest to its end, also of one that is asked later or by another limiter", async () => {
    const { limits } = watchLimits({
      large: rate(100, minute),
      small: rate(10, minute),
      late: rate(4, minute),
    });
    const others = watchLimits({ other: rate(2, minute), month: quota(3, Every.MONTH) });
    const [limiter, anotherLimiter] = [
      fastifyLimiter(limits, { headers: true }),
      fastifyLimiter(others.limits, { headers: true }),
    ];
    const app = fastify();
    await app.register(limiter, { large: byAddress, small: byAddress });
    await app.register(anotherLimiter);
    app.get("/", ok);
    app.get("/late", limiter.route({ late: beforeHandler(byAddress) }), ok);
    app.get("/other", anotherLimiter.route({ other: byAddress }), ok);
    app.get("/month", anotherLimiter.route({ month: byAddress }), ok);
    app.get("/own", async (_request, reply) => reply.header("x-ratelimit-remaining", 77).send("x"));
    expect(await ask(app)).toEqual([200, 10, 9, 60]);
    expect(await ask(app, "/late")).toEqual([200, 4, 3, 60]);
    expect(await ask(app, "/other")).toEqual([200, 2, 1, 60]);
    expect(await ask(app, "/own")).toEqual([200, 10, 77, 60]);
    for (let i = 0; i < 5; i++) await ask(app);
    expect(await ask(app, "/late")).toEqual([200, 10, 0, 60]);
    await pass(60 * SECOND);
    expect(await ask(app, "/month")).toEqual([200, 3, 2, 31 * 86_400 - 60]);
  });

  it("are missing on a refusal by failures or by open work, whichever was asked first", async () => {
    const { limits } = watchLimits({
      perCaller: rate(100, minute),
      signIns: failures(1, minute),
      open: concurrency(1),
    });
    const work = new Work();
    const app = fastify();
    const failed = (_request: FastifyRequest, reply: FastifyReply) => reply.statusCode === 401;
    const limiter = fastifyLimiter(limits, { headers: true, failed });
    await app.register(limiter, { perCaller: byAddress });
    app.get("/open", limiter.route({ open: byAddress }), work.run);
    app.get("/open-late", limiter.route({ open: beforeHandler(byAddress) }), ok);
    app.get("/sign-in", limiter.route({ signIns: byAddress }), async (_request, reply) =>
      reply.code(401).send("no"),
    );
    const first = ask(app, "/open");
    await until(() => work.open === 1);
    expect(await ask(app, "/open")).toEqual([429, ...NONE]);
    expect(await ask(app, "/open-late")).toEqual([429, ...NONE]);
    work.end();
    expect((await first)[0]).toBe(200);
    expect(await ask(app, "/sign-in")).toEqual([401, 100, 97, 60]);
    expect(await ask(app, "/sign-in")).toEqual([429, ...NONE]);
  });

  it("are missing while the store is away, since nobody knows what is left", async () => {
    const store = new SlowStore();
    const { limits } = watchLimits({ perCaller: rate(5, minute) }, { store });
    const app = fastify();
    await app.register(fastifyLimiter(limits, { headers: true }), { perCaller: byAddress });
    app.get("/", ok);
    expect(await ask(app)).toEqual([200, 5, 4, 60]);
    store.isAway = true;
    expect(await ask(app)).toEqual([200, ...NONE]);
  });
});
