import type { FastifyRequest, FastifyServerOptions } from "fastify";
import { addressKey, concurrency } from "limitwell";
import { describe, expect, it } from "vitest";
import { beforeHandler, fastifyLimiter } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, until } from "./moved-time.ts";
import { byAddress, describeEachWay, me, sendBodyOn, watchLimits } from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

const minute = { minutes: 1 } as const;
const ok = async () => "x";

interface Caller {
  readonly id: string;
  readonly plan: "free" | "paid";
}

/** What a hook finds out. */
const plans = new WeakMap<FastifyRequest, Caller["plan"]>();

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
    await app.register(fastifyLimiter(limits), { perCaller: byAddress });
    app.get("/", ok);
    const headers = forwarded === undefined ? {} : { "x-forwarded-for": forwarded };
    await app.inject({ url: "/", remoteAddress: PROXY, headers });
    const { perCaller } = await limits.inspect({ perCaller: addressKey(counted) });
    expect(perCaller?.left).toBe(4);
    expect(codes()).toEqual(says);
  });

  it.each<{ how: string; nameCaller: (ip: string) => string; says: readonly string[] }>([
    { how: "as Fastify has it", nameCaller: (ip) => ip, says: reported },
    { how: "by its /64", nameCaller: (ip) => addressKey(ip), says: reported },
    {
      how: "by its /56, as at a login",
      nameCaller: (ip) => addressKey(ip, { ipv6Prefix: 56 }),
      says: reported,
    },
    {
      how: "alone",
      nameCaller: (ip) => addressKey(ip, { ipv6Prefix: 128 }),
      says: reported,
    },
    { how: "by the /56 of another one", nameCaller: () => "ip:2001:db8:9:0:0:0:0:0/56", says: [] },
    { how: "never, and a user is called ip:ada/999", nameCaller: () => "ip:ada/999", says: [] },
  ])("is reported when the app counts it $how", async ({ nameCaller, says }) => {
    for (const remoteAddress of [PROXY, "2001:db8:1:2::9"]) {
      const { limits, codes } = watchLimits({ perCaller: rate(5, minute) });
      const app = fastify();
      await app.register(fastifyLimiter(limits), { perCaller: ({ ip }) => nameCaller(ip) });
      app.get("/", ok);
      const headers = { "x-forwarded-for": "1.2.3.4" };
      expect((await app.inject({ url: "/", remoteAddress, headers })).statusCode).toBe(200);
      expect(codes()).toEqual(says);
    }
  });

  it("is reported behind a proxy that nobody trusts, also when only the address is left", async () => {
    const { limits, codes } = watchLimits({ perUser: rate(5, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits), { perUser: () => undefined as unknown as string });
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
        app.get("/outside", async (request) => byAddress(request));
        await app.register(async (scope) => {
          await scope.register(fastifyLimiter(outer.limits), { perCaller: byAddress });
          for (const [index, { limits }] of inner.entries())
            await scope.register(async (deeper) => {
              await deeper.register(fastifyLimiter(limits), { perCaller: byAddress });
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

    it("is told what to write, once a limit counts by address", async () => {
      const { limits, notices } = watchLimits({ perCaller: rate(5, minute) });
      const app = fastify({ trustProxy: true });
      const limiter = fastifyLimiter(limits);
      await app.register(limiter, { perCaller: () => "ada" });
      app.get("/", ok);
      app.get("/by-address", limiter.route({ perCaller: byAddress }), ok);
      await app.inject("/");
      expect(notices).toEqual([]);
      await app.inject("/by-address");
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
    await fastifyLimiter(limits)(other, { perCaller: byAddress });
    app.get("/", ok);
    expect((await app.inject("/")).statusCode).toBe(200);
    expect(codes()).toEqual([]);
  });

  it("is told what to write when a proxy isn't trusted, and what not to write", async () => {
    const { limits, notices } = watchLimits({ perCaller: rate(5, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits), { perCaller: byAddress });
    app.get("/", ok);
    await app.inject({ url: "/", headers: { "x-forwarded-for": "1.2.3.4" } });
    expect(notices[0]?.message).toMatch(/fastify\(\{ trustProxy: ".+" \}\).*With true/);
  });

  describe("behind Cloudflare and a proxy of one's own", () => {
    const visitor = "1.2.3.4";
    const cloudflare = "198.51.100.1";
    const forwarded = {
      "x-forwarded-for": `${visitor}, ${cloudflare}`,
      "cf-connecting-ip": visitor,
    };

    it.each<{
      what: string;
      trustProxy: NonNullable<FastifyServerOptions["trustProxy"]>;
      who?: (request: FastifyRequest) => string | { id: string; plan: "free" };
      headers?: Readonly<Record<string, string>>;
      says: readonly string[];
    }>([
      { what: "only the proxy is trusted", trustProxy: PROXY, says: reported },
      {
        what: "only the proxy is trusted, and callers have a plan",
        trustProxy: PROXY,
        who: (request) => ({ id: byAddress(request), plan: "free" }),
        says: reported,
      },
      { what: "both are trusted", trustProxy: [PROXY, cloudflare], says: [] },
      { what: "everybody is trusted", trustProxy: true, says: trustsAll },
      { what: "nobody is trusted, that is said first", trustProxy: false, says: reported },
      {
        what: "the app finds the visitor in another way, such as with Hopwalk",
        trustProxy: false,
        who: () => addressKey(visitor),
        says: [],
      },
      {
        what: "the header holds no address",
        trustProxy: PROXY,
        headers: { ...forwarded, "cf-connecting-ip": "nobody" },
        says: [],
      },
    ])("says once what is wrong when $what", async ({ trustProxy, who, headers, says }) => {
      const { limits, codes } = watchLimits({ perCaller: rate({ free: 5, paid: 9 }, minute) });
      const app = fastify({ trustProxy });
      const name = who ?? byAddress;
      await app.register(fastifyLimiter(limits), {
        perCaller: (request) => {
          const caller = name(request);
          return typeof caller === "string" ? { id: caller, plan: "free" } : caller;
        },
      });
      app.get("/", ok);
      await app.inject({ url: "/", remoteAddress: PROXY, headers: headers ?? forwarded });
      expect(codes()).toEqual(says);
    });

    it("leads to Hopwalk", async () => {
      const { limits, notices } = watchLimits({ perCaller: rate(5, minute) });
      const app = fastify({ trustProxy: PROXY });
      await app.register(fastifyLimiter(limits), { perCaller: byAddress });
      app.get("/", ok);
      await app.inject({ url: "/", remoteAddress: PROXY, headers: forwarded });
      expect(notices.map(({ message }) => message)).toEqual([
        "limitwell PROXY_NOT_TRUSTED: visitors come through Cloudflare, but the address that is counted isn't theirs, so many of them count as one caller. Hopwalk finds the right one: https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/fastify.md. If you don't use Cloudflare, somebody has made its header up, and you can ignore this",
      ]);
    });
  });

  it("is still looked at after many requests, now and then", async () => {
    const { limits, codes } = watchLimits({ perCaller: rate(1000, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits), { perCaller: byAddress });
    app.get("/", ok);
    const askTimes = async (times: number, headers = {}) => {
      for (let asked = 0; asked < times; asked += 1) await app.inject({ url: "/", headers });
    };
    await askTimes(100);
    await askTimes(101, { "x-forwarded-for": "1.2.3.4" });
    expect(codes()).toEqual(reported);
  });

  it.each([
    { what: "requests", limit: rate(5, minute), asks: {} },
    {
      what: "open work that comes with a body",
      limit: concurrency(5),
      asks: { payload: { a: 1 } },
    },
  ])(
    "is never read for an app that counts the $what of its users, since that makes Node slower",
    async ({ limit, asks }) => {
      const { limits } = watchLimits({ perUser: limit });
      const app = fastify();
      let reads = 0;
      app.addHook("onRequest", async ({ raw }) => {
        const get = () => {
          reads += 1;
          return PROXY;
        };
        Object.defineProperty(raw.socket, "remoteAddress", { get });
      });
      await app.register(fastifyLimiter(limits), { perUser: () => "user:ada" });
      app.post("/", ok);
      expect((await app.inject({ method: "POST", url: "/", ...asks })).statusCode).toBe(200);
      expect(reads).toBe(0);
    },
  );

  it("is one caller for all addresses that can't be read, and that is reported with the text", async () => {
    const { limits, notices } = watchLimits({ perCaller: rate(2, minute) });
    const app = fastify({ trustProxy: () => true });
    await app.register(fastifyLimiter(limits), { perCaller: byAddress });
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
      what: "a connection that closed during a hook above the limiter",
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
      const limiter = fastifyLimiter(limits);
      await app.register(limiter);
      app.get("/", limiter.route({ perCaller: byAddress }, { runWhenCallerLeft: true }), ok);
      void app.inject({ url: "/", headers });
      await until(
        async () => (await limits.inspect({ perCaller: addressKey("") })).perCaller?.left === 4,
      );
      expect(notices.map(({ code }) => code)).toEqual(says.map(() => "CALLER_MISSING"));
      for (const [index, words] of says.entries()) expect(notices[index]?.message).toContain(words);
    },
  );

  // With a proxy to trust, Fastify throws when such a request is asked for its address.
  describe.each([{ trustProxy: false }, { trustProxy: PROXY }])(
    "a request whose body a hook sends on before the limit is asked, with trustProxy $trustProxy",
    ({ trustProxy }) => {
      const HOME = "2001:db8:1:2::9";

      async function countOne(nameCaller: (request: FastifyRequest) => Caller) {
        const { limits, codes } = watchLimits({ open: concurrency({ free: 3, paid: 9 }) });
        const app = fastify({ trustProxy });
        await app.register(fastifyLimiter(limits), { open: nameCaller });
        app.addHook("preValidation", async (request) => {
          plans.set(request, "paid");
          sendBodyOn(request);
        });
        const work = new Work();
        app.post("/", work.run);
        void app.inject({ method: "POST", url: "/", remoteAddress: HOME, payload: { a: 1 } });
        await until(() => work.open === 1);
        const left = async (open: Caller) => (await limits.inspect({ open })).open?.left;
        return { left, codes, end: () => work.end() };
      }

      it("counts for whom the app named on arrival, by as many bits as it says, and by its plan", async () => {
        const nameCaller = ({ ip }: { ip: string }): Caller => ({
          id: addressKey(ip, { ipv6Prefix: 56 }),
          plan: "paid",
        });
        const { left, codes, end } = await countOne(nameCaller);
        expect(await left(nameCaller({ ip: HOME }))).toBe(8);
        expect(codes()).toEqual([]);
        end();
      });

      it("counts by its address on arrival when the app can't name anybody then", async () => {
        const { left, codes, end } = await countOne((request) => {
          const plan = plans.get(request);
          if (plan === undefined) throw new Error("Its hook hasn't run yet");
          return { id: byAddress(request), plan };
        });
        expect(await left({ id: addressKey(HOME), plan: "paid" })).toBe(8);
        // Where its function fails later too, nobody knows the plan, and the smallest counts.
        expect(codes()).toEqual(trustProxy ? ["SIZE_UNUSABLE"] : []);
        end();
      });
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
    await app.register(fastifyLimiter(limits), { perCaller: byAddress });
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
      await app.register(fastifyLimiter(limits), { perUser: perUser as () => string });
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
      await app.register(fastifyLimiter(watched.limits), {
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
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter);
    const perEmail = second.beforeHandler(({ body }) => (body as { email: string }).email);
    app.post("/", limiter.route({ perEmail }), ok);
    await app.inject({ method: "POST", url: "/", payload: { email: "ada@example.com" } });
    const { perEmail: ada } = await limits.inspect({ perEmail: "ada@example.com" });
    expect(ada?.left).toBe(4);
    expect(codes()).toEqual([]);
  });

  it("is named right before the handler, also at a limit that is called like something every object has", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute), constructor: rate(5, minute) });
    const app = fastify();
    await app.register(fastifyLimiter(limits), {
      perCaller: byAddress,
      constructor: beforeHandler(() => "ada"),
    });
    app.get("/", ok);
    await app.inject("/");
    const all = await limits.inspect({ perCaller: me, constructor: "ada" });
    expect(all).toMatchObject({ perCaller: { left: 4 }, constructor: { left: 4 } });
  });

  it("is reported with what to do when it stands in the body and `beforeHandler` was forgotten", async () => {
    const { limits, notices } = watchLimits({ perEmail: rate(5, minute) });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter);
    const perEmail = ({ body }: FastifyRequest) => (body as { email: string }).email;
    app.post("/", limiter.route({ perEmail }), ok);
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
    await app.register(fastifyLimiter(limits), {
      perId: () => ids[named++ % 2] as string,
      perUser: () => plans[asked++ % 2] ?? plans[0],
    });
    app.get("/", ok);
    await app.inject("/");
    expect([named, asked]).toEqual([2, 2]);
    expect(codes()).toEqual([]);
  });
});
