import type { FastifyReply, FastifyRequest } from "fastify";
import { concurrency, failures, rate } from "limitwell";
import { expect, it } from "vitest";
import { beforeHandler, fastifyLimiter } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, settle, until } from "./moved-time.ts";
import {
  byAddress,
  describeEachFastify,
  describeFastifyWithTimeLimit,
  me,
  Protocol,
  TestApp,
  watchLimits,
} from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

/** One at a time, and the next ones wait. */
const limitOpen = () =>
  watchLimits({ open: concurrency(1, { overLimit: { waitUpTo: { seconds: 30 } } }) });

describeEachFastify("an app that closes, with $version", ({ fastify }) => {
  it.each(["the same limiter", "a limiter of its own"])(
    "refuses who waits at once, lets who runs finish, and leaves another app with $0 alone",
    async (which) => {
      const { limits } = limitOpen();
      const limiter = fastifyLimiter(limits);
      const work = new Work();
      const [closes, stays] = [fastify(), fastify()];
      await closes.register(limiter, { open: byAddress });
      await stays.register(which === "the same limiter" ? limiter : fastifyLimiter(limits), {
        open: byAddress,
      });
      for (const app of [closes, stays]) app.get("/", work.run);
      const runs = closes.inject("/");
      await until(() => work.open === 1);
      const [waits, waitsElsewhere] = [closes.inject("/"), stays.inject("/")];
      await settle();
      const closed = closes.close();
      const refused = await waits;
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toMatchObject({ reason: "CLOSING" });
      work.end();
      expect((await runs).statusCode).toBe(200);
      await closed;
      await until(() => work.open === 1);
      const waitsLater = stays.inject("/");
      await settle();
      work.end();
      expect((await waitsElsewhere).statusCode).toBe(200);
      await until(() => work.open === 1);
      work.end();
      expect((await waitsLater).statusCode).toBe(200);
    },
  );

  it("refuses a request that would begin to wait only now", async () => {
    const { limits } = limitOpen();
    const [hook, work] = [new Work(), new Work()];
    const app = fastify();
    app.addHook("onRequest", async ({ url }) => {
      if (url === "/late") await hook.run();
    });
    await app.register(fastifyLimiter(limits), { open: byAddress });
    for (const url of ["/", "/late"]) app.get(url, work.run);
    const runs = app.inject("/");
    await until(() => work.open === 1);
    const late = app.inject("/late");
    await until(() => hook.open === 1);
    const closed = app.close();
    await settle();
    hook.end();
    expect((await late).json()).toMatchObject({ statusCode: 503, reason: "CLOSING" });
    work.end();
    expect((await runs).statusCode).toBe(200);
    await closed;
  });

  it("still tells the work of a request when its caller leaves after its wait has ended", async () => {
    const { limits } = watchLimits({
      perCaller: rate(5, { minutes: 1 }),
      model: concurrency(1, { overLimit: { waitUpTo: { seconds: 30 } } }),
    });
    const limiter = fastifyLimiter(limits);
    const [work, log] = [new Work(), new Work()];
    const signals: (AbortSignal | undefined)[] = [];
    const app = new TestApp({ fastify, protocol: Protocol.HTTP_1 });
    await app.app.register(limiter, { perCaller: byAddress, model: beforeHandler(byAddress) });
    app.app.addHook("preValidation", async (request) => {
      signals.push(limiter.held(request)?.signal);
    });
    app.app.addHook("onSend", async (_request, reply) => {
      if (reply.statusCode === 503) await log.run();
    });
    app.app.get("/", work.run);
    await app.listen();
    const runs = await app.send("/");
    await until(() => work.open === 1);
    const waits = await app.send("/");
    await until(() => signals.length === 2);
    await settle();
    const closed = app.app.close();
    await until(() => log.open === 1);
    expect(signals[1]?.aborted).toBe(false);
    await waits.leave();
    await until(() => signals[1]?.aborted === true);
    log.end();
    work.end();
    await runs.answer;
    await closed;
  });
});

describeEachFastify("a time limit of the app, with $version", ({ fastify }) => {
  it("that answers a request takes it out of the line, and it takes nobody's turn", async () => {
    const { limits } = limitOpen();
    const work = new Work();
    const app = fastify();
    app.addHook("onRequest", (request, reply: FastifyReply, done) => {
      if (request.url === "/hurried") setTimeout(() => reply.code(504).send("too slow"), SECOND);
      done();
    });
    await app.register(fastifyLimiter(limits), { open: byAddress });
    for (const url of ["/", "/hurried"]) app.get(url, work.run);
    const first = app.inject("/");
    await until(() => work.open === 1);
    const hurried = app.inject("/hurried");
    await settle();
    const last = app.inject("/");
    await settle();
    await pass(SECOND);
    expect((await hurried).statusCode).toBe(504);
    work.end();
    expect((await first).statusCode).toBe(200);
    await until(() => work.open === 1);
    work.end();
    expect((await last).statusCode).toBe(200);
    expect(work.begun).toBe(2);
    expect((await limits.inspect({ open: me })).open?.left).toBe(1);
  });
});

describeFastifyWithTimeLimit("the time limit of Fastify itself", ({ fastify }) => {
  it("answers while a hook is busy: open work holds nothing any more, as when its caller leaves then", async () => {
    const { limits } = watchLimits({ open: concurrency(1) });
    const app = fastify({ handlerTimeout: SECOND });
    await app.register(fastifyLimiter(limits), { open: byAddress });
    const hook = new Work();
    app.addHook("preHandler", async () => void (await hook.run()));
    app.get("/", async () => "in");
    const answer = app.inject("/");
    await until(() => hook.open === 1);
    await pass(SECOND);
    expect((await answer).statusCode).toBe(503);
    await until(async () => (await limits.inspect({ open: me })).open?.left === 1);
    hook.end();
    await app.close();
  });

  it("answers while a hook checks a password: the attempt keeps its place, since nobody sees the hook end", async () => {
    const { limits } = watchLimits({ signIns: failures(5, { minutes: 15 }) });
    const failed = (_request: FastifyRequest, reply: FastifyReply) => reply.statusCode === 401;
    const left = async () => (await limits.inspect({ signIns: me })).signIns?.left;
    const check = new Work();
    const app = fastify({ handlerTimeout: SECOND });
    await app.register(fastifyLimiter(limits, { failed }), { signIns: byAddress });
    app.addHook("preHandler", async (_request, reply) => {
      await check.run();
      reply.code(401).send("no");
    });
    app.get("/", async () => "in");
    for (let round = 0; round < 3; round++) {
      const all = Array.from({ length: 20 }, () => app.inject("/"));
      await until(() => check.open === 5);
      await settle();
      await pass(SECOND);
      const answers = await Promise.all(all);
      expect(new Set(answers.map(({ statusCode }) => statusCode))).toEqual(new Set([503]));
    }
    expect(check.begun).toBe(5);
    expect(await left()).toBe(0);
    await pass(30 * SECOND);
    expect(await left()).toBe(5);
    check.end();
    await app.close();
  });

  // Fastify skips all later hooks for errors, ours too, when one of the app fails.
  it.each([
    ["takes its time", () => undefined],
    ["takes its time and fails", () => Promise.reject(new Error("the log is full"))],
  ])(
    "answers while a hook checks a password, and a hook for errors %s: the attempt keeps its place also when its sender leaves",
    async (_what, end) => {
      const { limits } = watchLimits({ signIns: failures(5, { minutes: 15 }) });
      const left = async () => (await limits.inspect({ signIns: me })).signIns?.left;
      const [check, log] = [new Work(), new Work()];
      const connection = { fastify, protocol: Protocol.HTTP_1 };
      const app = new TestApp(connection, { handlerTimeout: SECOND });
      app.app.addHook("onError", async () => {
        await log.run();
        await end();
      });
      const limiter = fastifyLimiter(limits, {
        failed: (_request, reply) => reply.statusCode === 401,
      });
      await app.app.register(limiter, { signIns: byAddress });
      app.app.addHook("preHandler", async () => void (await check.run()));
      app.app.get("/", async () => "in");
      await app.listen();
      const leaves = await app.send("/");
      await until(() => check.open === 1);
      await pass(SECOND);
      await until(() => log.open === 1);
      await leaves.leave();
      await settle();
      expect(await left()).toBe(4);
      log.end();
      await settle();
      expect(await left()).toBe(4);
      check.end();
    },
  );
});
