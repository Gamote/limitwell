import type { FastifyRequest, FastifyServerOptions } from "fastify";
import { addressKey } from "limitwell";
import { describe, expect, it } from "vitest";
import { beforeHandler, fastifyLimits, ip } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, until } from "./moved-time.ts";
import { describeEachWay, me, sendBodyOn, watchLimits } from "./test-app.ts";

moveTimeByHand();

const minute = { minutes: 1 } as const;
const ok = async () => "x";

describeEachWay("who is counted, on $way with $version", ({ fastify, rate }) => {
  const PROXY = "10.0.0.1";
  const reported = ["PROXY_NOT_TRUSTED"];
  const trustsAll = ["FRAMEWORK_TRUSTS_EVERY_PROXY"];

  it.each<{
    what: string;
    trustProxy: NonNullable<FastifyServerOptions["trustProxy"]>;
    forwarded?: string;
    counted: string;
    says: readonly string[];
  }>([
    { what: "no proxy", trustProxy: false, counted: PROXY, says: [] },
    {
      what: "no proxy, and a forged header",
      trustProxy: false,
      forwarded: "9.9.9.9",
      counted: PROXY,
      says: reported,
    },
    {
      what: "a proxy that is named",
      trustProxy: PROXY,
      forwarded: "1.2.3.4",
      counted: "1.2.3.4",
      says: [],
    },
    {
      what: "a proxy that is named, and a forged header",
      trustProxy: PROXY,
      forwarded: "9.9.9.9, 1.2.3.4",
      counted: "1.2.3.4",
      says: [],
    },
    {
      what: "two proxies that are named, and a forged header",
      trustProxy: [PROXY, "10.0.0.2"],
      forwarded: "9.9.9.9, 1.2.3.4, 10.0.0.2",
      counted: "1.2.3.4",
      says: [],
    },
    {
      what: "a proxy with another address",
      trustProxy: "10.9.9.9",
      forwarded: "1.2.3.4",
      counted: PROXY,
      says: reported,
    },
    { what: "a proxy that is named, and no header", trustProxy: PROXY, counted: PROXY, says: [] },
    {
      what: "any proxy, and a forged header",
      trustProxy: true,
      forwarded: "9.9.9.9, 1.2.3.4",
      counted: "9.9.9.9",
      says: trustsAll,
    },
    { what: "any proxy, and no header", trustProxy: true, counted: PROXY, says: trustsAll },
    {
      what: "a proxy that a function of the app has checked",
      trustProxy: () => true,
      forwarded: "1.2.3.4",
      counted: "1.2.3.4",
      says: [],
    },
    {
      what: "a number of proxies, and no header",
      trustProxy: 1 as unknown as string,
      counted: PROXY,
      says: [],
    },
  ])("is one address behind $what", async ({ trustProxy, forwarded, counted, says }) => {
    const { limits, codes } = watchLimits({ perCaller: rate(5, minute) });
    const app = fastify({ trustProxy });
    await app.register(fastifyLimits(limits), { perCaller: ip });
    app.get("/", ok);
    const headers = forwarded === undefined ? {} : { "x-forwarded-for": forwarded };
    await app.inject({ url: "/", remoteAddress: PROXY, headers });
    const { perCaller } = await limits.inspect({ perCaller: addressKey(counted) });
    expect(perCaller?.left).toBe(4);
    expect(codes()).toEqual(says);
  });

  it("is reported behind a proxy that nobody trusts, also when only the address is left", async () => {
    const { limits, codes } = watchLimits({ perUser: rate(5, minute) });
    const app = fastify();
    await app.register(fastifyLimits(limits), { perUser: () => undefined as unknown as string });
    app.get("/", ok);
    const headers = { "x-forwarded-for": "1.2.3.4" };
    await app.inject({ url: "/", remoteAddress: PROXY, headers });
    expect((await limits.inspect({ perUser: addressKey(PROXY) })).perUser?.left).toBe(4);
    expect(codes().sort()).toEqual(["CALLER_MISSING", "PROXY_NOT_TRUSTED"]);
  });

  describe("where Fastify trusts every proxy", () => {
    it("is reported once for each app, also for limits in several scopes and hours later", async () => {
      const outer = watchLimits({ perCaller: rate(100, minute) });
      const inner = [1, 2].map(() => watchLimits({ perCaller: rate(100, minute) }));
      const start = async () => {
        const app = fastify({ trustProxy: true });
        app.get("/outside", async (request) => ip(request));
        await app.register(async (scope) => {
          await scope.register(fastifyLimits(outer.limits), { perCaller: ip });
          for (const [index, { limits }] of inner.entries())
            await scope.register(async (deeper) => {
              await deeper.register(fastifyLimits(limits), { perCaller: ip });
              deeper.get(`/${index}`, ok);
            });
        });
        expect((await app.inject("/outside")).statusCode).toBe(200);
        await app.inject("/0");
        // Within an hour the log would leave out a second one by itself.
        await pass(3601 * SECOND);
        await app.inject("/1");
        await app.inject("/0");
      };
      const all = () => [outer, ...inner].flatMap(({ codes }) => codes());
      await start();
      expect(all()).toEqual(trustsAll);
      await start();
      expect(all()).toEqual([...trustsAll, ...trustsAll]);
    });

    it("is told what to write, and not at each start of an app that names its callers by itself", async () => {
      const { limits, notices } = watchLimits({ perCaller: rate(5, minute) });
      const app = fastify({ trustProxy: true });
      const protect = fastifyLimits(limits);
      await app.register(protect, { perCaller: (request) => addressKey(request.ip) });
      app.get("/", ok);
      app.get("/by-ip", protect.route({ perCaller: ip }), ok);
      await app.inject("/");
      expect(notices).toEqual([]);
      await app.inject("/by-ip");
      expect(notices.map(({ message }) => message)).toEqual([
        'limitwell FRAMEWORK_TRUSTS_EVERY_PROXY: trustProxy is true, so visitors can make up their address and get around your limits, unless your proxy replaces X-Forwarded-For. Name the address of your proxy: fastify({ trustProxy: "10.0.0.5" })',
      ]);
    });
  });

  it.each([
    { does: "keeps its options somewhere else", options: { trustProxy: true }, at: "options" },
    { does: "has no options any more", options: undefined, at: "fastify.options" },
  ])("is counted, and nothing is said, when Fastify $does", async ({ options, at }) => {
    const { limits, codes } = watchLimits({ perCaller: rate(5, minute) });
    const app = fastify({ trustProxy: true });
    const own = Reflect.ownKeys(app).filter((key) => String(key) === "Symbol(fastify.options)");
    Object.assign(app, { [Symbol(at)]: options });
    const other = new Proxy(app, {
      ownKeys: (all) => Reflect.ownKeys(all).filter((key) => !own.includes(key)),
    });
    await fastifyLimits(limits)(other, { perCaller: ip });
    app.get("/", ok);
    expect((await app.inject("/")).statusCode).toBe(200);
    expect(codes()).toEqual([]);
  });

  it("is told how to write `ip` when it is called by the app", () => {
    expect(() => (ip as () => unknown)()).toThrow("Write `ip` without parentheses");
  });

  it("is told what to write when a proxy isn't trusted, and what not to write", async () => {
    const { limits, notices } = watchLimits({ perCaller: rate(5, minute) });
    const app = fastify();
    await app.register(fastifyLimits(limits), { perCaller: ip });
    app.get("/", ok);
    await app.inject({ url: "/", headers: { "x-forwarded-for": "1.2.3.4" } });
    expect(notices[0]?.message).toMatch(/fastify\(\{ trustProxy: ".+" \}\).*With true/);
  });

  it("is one caller for all addresses that can't be read, and that is reported with the text", async () => {
    const { limits, notices } = watchLimits({ perCaller: rate(2, minute) });
    const app = fastify({ trustProxy: () => true });
    await app.register(fastifyLimits(limits), { perCaller: ip });
    app.get("/", ok);
    const all: number[] = [];
    for (const forwarded of ["unknown", "_hidden", "somebody"]) {
      const headers = { "x-forwarded-for": forwarded };
      all.push((await app.inject({ url: "/", headers })).statusCode);
    }
    expect(all).toEqual([200, 200, 429]);
    expect(notices).toMatchObject([
      { code: "CALLER_MISSING", message: expect.stringContaining('"unknown"') },
    ]);
  });

  it.each<{
    what: string;
    socket: object | null;
    headers?: Readonly<Record<string, string>>;
    says: readonly string[];
  }>([
    {
      what: "a connection that was reset right after the request, which Node doesn't know yet",
      socket: { remoteAddress: undefined, localAddress: "127.0.0.1" },
      says: [],
    },
    {
      what: "the same connection, with a proxy that the app trusts at its other end",
      socket: { remoteAddress: undefined, localAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "1.2.3.4" },
      says: [],
    },
    {
      what: "a connection that closed during a hook above the plugin",
      socket: { remoteAddress: undefined, localAddress: undefined, destroyed: true },
      says: [],
    },
    {
      what: "a Unix socket",
      socket: { remoteAddress: undefined, localAddress: undefined },
      says: ["Look at what trustProxy says"],
    },
    {
      what: "a connection that a hook has taken off the request with its body",
      socket: null,
      says: ["another server"],
    },
  ])(
    "has no address behind $what: only what the app does is reported",
    async ({ socket, headers = {}, says }) => {
      const { limits, notices } = watchLimits({ perCaller: rate(5, minute) });
      const app = fastify({ trustProxy: "127.0.0.1" });
      app.addHook("onRequest", async (request) => {
        if (socket === null) sendBodyOn(request);
        else
          for (const [name, value] of Object.entries(socket))
            Object.defineProperty(request.raw.socket, name, { value });
      });
      const protect = fastifyLimits(limits);
      await app.register(protect);
      app.get("/", protect.route({ perCaller: ip }, { runWhenCallerLeft: true }), ok);
      void app.inject({ url: "/", headers });
      await until(
        async () => (await limits.inspect({ perCaller: addressKey("") })).perCaller?.left === 4,
      );
      expect(notices.map(({ code }) => code)).toEqual(says.map(() => "CALLER_MISSING"));
      for (const [index, words] of says.entries()) expect(notices[index]?.message).toContain(words);
    },
  );

  it("keeps the address that the app gives it by itself when a hook has sent its body on", async () => {
    const { limits, codes } = watchLimits({ perCaller: rate(5, minute) });
    const app = fastify();
    app.decorateRequest("ip", {
      getter() {
        return String(this.headers["x-visitor"]);
      },
    });
    app.addHook("onRequest", async (request) => sendBodyOn(request));
    await app.register(fastifyLimits(limits), { perCaller: ip });
    app.get("/", ok);
    void app.inject({ url: "/", headers: { "x-visitor": "1.2.3.4" } });
    const caller = { perCaller: addressKey("1.2.3.4") };
    await until(async () => (await limits.inspect(caller)).perCaller?.left === 4);
    expect(codes()).toEqual([]);
  });

  it.each<{ way: string; perUser: () => unknown }>([
    { way: "an object without an id", perUser: () => ({ user: "ada" }) },
    { way: "a promise", perUser: async () => "ada" },
  ])(
    "is nobody when a function answers with $way, and no second name is reported",
    async ({ perUser }) => {
      const { limits, codes } = watchLimits({ perUser: rate(5, minute) });
      const app = fastify();
      await app.register(fastifyLimits(limits), { perUser: perUser as () => string });
      app.get("/", ok);
      await app.inject("/");
      expect(codes()).toEqual(["CALLER_MISSING"]);
    },
  );

  describe.each(["onRequest", "preHandler"] as const)("a route that signs in at %s", (hook) => {
    /** A limit for each user, and a route whose own hook finds out who that is. */
    async function signInAt(isMarked: boolean) {
      const watched = watchLimits({ perUser: rate(5, minute) });
      const users = new WeakMap<FastifyRequest, string>();
      const nameUser = (request: FastifyRequest) => users.get(request) as string;
      const app = fastify();
      await app.register(fastifyLimits(watched.limits), {
        perUser: isMarked ? beforeHandler(nameUser) : nameUser,
      });
      const signIn = async (request: FastifyRequest) => {
        users.set(request, "ada");
      };
      app.get("/", { [hook]: signIn }, ok);
      await app.inject("/");
      return watched;
    }

    it("counts its user with `beforeHandler`", async () => {
      const { limits, codes } = await signInAt(true);
      expect((await limits.inspect({ perUser: "ada" })).perUser?.left).toBe(4);
      expect(codes()).toEqual([]);
    });

    it("counts by address without it, and that is reported with what to do", async () => {
      const { limits, notices } = await signInAt(false);
      expect((await limits.inspect({ perUser: me })).perUser?.left).toBe(4);
      expect(notices).toContainEqual(
        expect.objectContaining({
          code: "CALLER_KNOWN_LATER",
          limit: "perUser",
          route: "GET /",
          message: expect.stringContaining("beforeHandler"),
        }),
      );
    });
  });

  it("stands in the body, also with the `beforeHandler` of a second copy of this package", async () => {
    const { limits, codes } = watchLimits({ perEmail: rate(5, minute) });
    const file = "../src/callers/before-handler.ts?second";
    const second: { beforeHandler: typeof beforeHandler } = await import(file);
    expect(second.beforeHandler).not.toBe(beforeHandler);
    const protect = fastifyLimits(limits);
    const app = fastify();
    await app.register(protect);
    const perEmail = second.beforeHandler(({ body }) => (body as { email: string }).email);
    app.post("/", protect.route({ perEmail }), ok);
    await app.inject({ method: "POST", url: "/", payload: { email: "ada@example.com" } });
    const { perEmail: ada } = await limits.inspect({ perEmail: "ada@example.com" });
    expect(ada?.left).toBe(4);
    expect(codes()).toEqual([]);
  });

  it("is named right before the handler, also at a limit that is called like something every object has", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute), constructor: rate(5, minute) });
    const app = fastify();
    await app.register(fastifyLimits(limits), {
      perCaller: ip,
      constructor: beforeHandler(() => "ada"),
    });
    app.get("/", ok);
    await app.inject("/");
    const all = await limits.inspect({ perCaller: me, constructor: "ada" });
    expect(all).toMatchObject({ perCaller: { left: 4 }, constructor: { left: 4 } });
  });

  it("is reported with what to do when it stands in the body and `beforeHandler` was forgotten", async () => {
    const { limits, notices } = watchLimits({ perEmail: rate(5, minute) });
    const protect = fastifyLimits(limits);
    const app = fastify();
    await app.register(protect);
    const perEmail = ({ body }: FastifyRequest) => (body as { email: string }).email;
    app.post("/", protect.route({ perEmail }), ok);
    await app.inject({ method: "POST", url: "/", payload: { email: "ada@example.com" } });
    expect(notices).toContainEqual(
      expect.objectContaining({
        code: "CALLER_KNOWN_LATER",
        limit: "perEmail",
        route: "POST /",
        message: expect.stringContaining("beforeHandler"),
      }),
    );
  });

  it("is the same caller as a number, as text and with a plan, so nothing is reported", async () => {
    const { limits, codes } = watchLimits({
      perUser: rate({ free: 5, paid: 10 }, minute),
      perId: rate(5, minute),
    });
    const app = fastify();
    const ids = [42, "42"];
    const plans = [
      { id: 42, plan: "free" },
      { id: "42", plan: "paid" },
    ] as const;
    let named = 0;
    let asked = 0;
    await app.register(fastifyLimits(limits), {
      perId: () => ids[named++ % 2] as string,
      perUser: () => plans[asked++ % 2] ?? plans[0],
    });
    app.get("/", ok);
    await app.inject("/");
    expect([named, asked]).toEqual([2, 2]);
    expect(codes()).toEqual([]);
  });
});
