import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteOptions as FastifyRoute,
} from "fastify";
import {
  concurrency,
  defineLimits,
  failures,
  NoConnection,
  type rate,
  type Store,
  skip,
} from "limitwell";
import { describe, expect, it, vi } from "vitest";
import { beforeHandler, fastifyLimiter } from "../src/index.ts";
import { MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";
import { SlowStore } from "./slow-store.ts";
import { byAddress, describeEachWay, me, watchLimits } from "./test-app.ts";

moveTimeByHand();

const minute = { minutes: 1 } as const;
const ok = async () => "x";

/** The last part of `explain`, with what stands in each of its columns. */
function listRoutes({ explain }: { explain: () => string }) {
  const rows = explain().split("\n\n").at(-1)?.split("\n");
  return rows?.map((row) => row.split(/ {3,}/));
}

describeEachWay("which limits hold, on $way with $version", ({ fastify, routing, rate }) => {
  /** The status of each of so many requests, one after the other. */
  async function askTimes(app: FastifyInstance, times: number, url = "/", method = "GET") {
    const all: number[] = [];
    for (let i = 0; i < times; i++)
      all.push((await app.inject({ url, method: method as "GET" })).statusCode);
    return all;
  }

  it("limits every route of the scope and of the scopes inside once, whatever its method or its parameters", async () => {
    const { limits } = watchLimits({ perCaller: rate(100, minute) });
    const app = fastify();
    app.get("/before", ok);
    await app.register(fastifyLimiter(limits), { perCaller: byAddress });
    app.get("/a", ok);
    app.get("/orders/:id", ok);
    app.route({ method: ["PUT", "POST"], url: "/b", handler: ok });
    await app.register(
      async (inner) => {
        inner.get("/c", ok);
        await inner.register(async (deep) => void deep.get("/d", ok));
      },
      { prefix: "/in" },
    );
    const asked = [
      ["GET", "/before", 200],
      ["GET", "/a", 200],
      ["HEAD", "/a", 200],
      ["GET", "/orders/1", 200],
      ["GET", "/orders/2", 200],
      ["PUT", "/b", 200],
      ["POST", "/b", 200],
      ["GET", "/in/c", 200],
      ["GET", "/in/d", 200],
      ["GET", "/nowhere", 404],
    ] as const;
    const left: (number | undefined)[] = [];
    for (const [method, url, status] of asked) {
      expect((await app.inject({ method, url })).statusCode).toBe(status);
      left.push((await limits.inspect({ perCaller: me })).perCaller?.left);
    }
    expect(left).toEqual(asked.map((_, index) => 99 - index));
  });

  it("meets the same limits under every spelling of a path that the app allows", async () => {
    const { limits } = watchLimits({ perCaller: rate(3, minute) });
    const app = fastify(
      routing({ caseSensitive: false, ignoreTrailingSlash: true, ignoreDuplicateSlashes: true }),
    );
    const limiter = fastifyLimiter(limits);
    await app.register(limiter);
    app.get("/things", limiter.route({ perCaller: byAddress }), ok);
    const all: number[] = [];
    for (const url of ["/things", "/THINGS", "/things/", "//things"])
      all.push((await app.inject(url)).statusCode);
    expect(all).toEqual([200, 200, 200, 429]);
  });

  it("decides the limits of the app, of a scope and of a route together: a refusal by one costs nothing at the others", async () => {
    const { limits } = watchLimits({
      ofApp: rate(10, minute),
      ofScope: rate(10, minute),
      ofRoute: rate(1, minute),
    });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter, { ofApp: byAddress });
    await app.register(async (scope) => {
      await scope.register(limiter, { ofScope: byAddress });
      scope.get("/", limiter.route({ ofRoute: byAddress }), ok);
    });
    expect(await askTimes(app, 4)).toEqual([200, 429, 429, 429]);
    expect(await limits.inspect({ ofApp: me, ofScope: me, ofRoute: me })).toMatchObject({
      ofApp: { left: 9 },
      ofScope: { left: 9 },
      ofRoute: { left: 0 },
    });
  });

  it("holds in a scope for the routes above the second registration too", async () => {
    const { limits } = watchLimits({ ofApp: rate(10, minute), ofScope: rate(1, minute) });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter, { ofApp: byAddress });
    await app.register(async (scope) => {
      scope.get("/", ok);
      await scope.register(limiter, { ofScope: byAddress });
    });
    expect(await askTimes(app, 2)).toEqual([200, 429]);
  });

  it("never limits a route outside of the scope or with `limiter.skip`, and limits one with options alone", async () => {
    const { limits } = watchLimits({ perCaller: rate(1, minute) });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    app.post("/outside", ok);
    await app.register(async (api) => {
      await api.register(limiter, { perCaller: byAddress });
      api.post("/none", limiter.skip, ok);
      api.post("/hook", limiter.route({}, { runWhenCallerLeft: true }), ok);
      api.post("/export", limiter.route({}, { runWhenCallerLeft: false }), ok);
    });
    expect(await askTimes(app, 3, "/outside", "POST")).toEqual([200, 200, 200]);
    expect(await askTimes(app, 3, "/none", "POST")).toEqual([200, 200, 200]);
    expect(await askTimes(app, 2, "/hook", "POST")).toEqual([200, 429]);
    expect(await askTimes(app, 1, "/export", "POST")).toEqual([429]);
  });

  it.each(["handler", "hook"])(
    "counts a request once when its %s finds nothing and hands it to the not-found handler",
    async (place) => {
      const { limits } = watchLimits({ perCaller: rate(5, minute), late: rate(5, minute) });
      const app = fastify();
      await app.register(fastifyLimiter(limits), {
        perCaller: byAddress,
        late: beforeHandler(byAddress),
      });
      const findNothing = (_request: FastifyRequest, reply: FastifyReply) => {
        reply.callNotFound();
      };
      if (place === "handler") app.get("/things/7", findNothing);
      else app.get("/things/7", { preValidation: findNothing }, ok);
      expect((await app.inject("/things/7")).statusCode).toBe(404);
      expect(await limits.inspect({ perCaller: me, late: me })).toMatchObject({
        perCaller: { left: 4 },
        late: { left: 4 },
      });
    },
  );

  it("says nothing about an address that leads nowhere where open work is limited, nor about a plain route above the limiter", async () => {
    const [rates, open] = [
      watchLimits({ perCaller: rate(5, minute) }),
      watchLimits({ open: concurrency(5) }),
    ];
    const app = fastify();
    app.get("/above", ok);
    await app.register(fastifyLimiter(rates.limits), { perCaller: byAddress });
    expect(await askTimes(app, 1, "/above")).toEqual([200]);
    const other = fastify();
    await other.register(fastifyLimiter(open.limits), { open: byAddress });
    expect(await askTimes(other, 1, "/nowhere")).toEqual([404]);
    expect([...rates.codes(), ...open.codes()]).toEqual([]);
  });

  it("lets the innermost function name the caller, so that a route can leave a limit out", async () => {
    const { limits } = watchLimits({ perCaller: rate(1, minute) });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter, { perCaller: byAddress });
    app.get("/", ok);
    app.get("/own", limiter.route({ perCaller: () => "somebody" }), ok);
    app.get("/free", limiter.route({ perCaller: () => skip }), ok);
    expect(await askTimes(app, 2)).toEqual([200, 429]);
    expect(await askTimes(app, 2, "/own")).toEqual([200, 429]);
    expect(await askTimes(app, 3, "/free")).toEqual([200, 200, 200]);
  });

  it.each<{ way: string; perUser: () => string; error?: object }>([
    { way: "names nobody", perUser: () => undefined as unknown as string },
    {
      way: "throws",
      perUser: () => {
        throw new Error("nobody signed in");
      },
      error: { message: "nobody signed in" },
    },
    {
      way: "gives a promise, here one that rejects",
      perUser: (async () => {
        throw new Error("no database");
      }) as never,
      error: { message: expect.stringContaining("a promise") },
    },
  ])(
    "counts by address, and says so, when the function of the app $way",
    async ({ perUser, error }) => {
      const { limits, notices } = watchLimits({ perUser: rate(2, minute) });
      const app = fastify();
      await app.register(fastifyLimiter(limits), { perUser });
      app.get("/", ok);
      expect(await askTimes(app, 3)).toEqual([200, 200, 429]);
      expect((await limits.inspect({ perUser: me })).perUser?.left).toBe(0);
      expect(notices).toMatchObject([
        { code: "CALLER_MISSING", limit: "perUser", route: "GET /", ...(error && { error }) },
      ]);
    },
  );

  describe("the mark of a route", () => {
    const twice = [200, 429];

    it.each<{ way: string; add: (app: FastifyInstance, mark: object) => unknown }>([
      { way: "alone", add: (app, mark) => app.get("/", mark, ok) },
      {
        way: "before a config",
        add: (app, mark) => app.get("/", { ...mark, config: { a: 1 } }, ok),
      },
      {
        way: "after a config",
        add: (app, mark) => app.get("/", { config: { a: 1 }, ...mark }, ok),
      },
      {
        way: "through Object.assign",
        add: (app, mark) => app.get("/", Object.assign({ config: { a: 1 } }, mark), ok),
      },
      {
        way: "in app.route",
        add: (app, mark) => app.route({ method: "GET", url: "/", ...mark, handler: ok }),
      },
      {
        way: "with two methods",
        add: (app, mark) => app.route({ method: ["GET", "POST"], url: "/", ...mark, handler: ok }),
      },
      {
        way: "in a scope inside",
        add: (app, mark) => app.register(async (scope) => void scope.get("/", mark, ok)),
      },
      {
        way: "beside a hook of the route",
        add: (app, mark) => app.get("/", { ...mark, preHandler: async () => undefined }, ok),
      },
    ])("holds $way", async ({ add }) => {
      const { limits } = watchLimits({ perCaller: rate(1, minute) });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter);
      await add(app, limiter.route({ perCaller: byAddress }));
      expect(await askTimes(app, 2)).toEqual(twice);
      expect((await app.inject({ method: "HEAD", url: "/" })).statusCode).toBe(429);
    });

    it.each<{ way: string; replace: (config: FastifyRoute["config"]) => object }>([
      { way: "replaces its config", replace: () => ({ b: 2 }) },
      {
        way: "copies its config through JSON",
        replace: (config = {}) => JSON.parse(JSON.stringify(config)),
      },
    ])(
      "holds when another plugin $way afterwards, and gives its place back",
      async ({ replace }) => {
        const { limits } = watchLimits({ perCaller: rate(2, minute), open: concurrency(1) });
        const limiter = fastifyLimiter(limits);
        const app = fastify();
        await app.register(limiter, { open: byAddress });
        app.addHook("onRoute", (route) => {
          route.config = replace(route.config);
        });
        const mark = limiter.route({ perCaller: byAddress });
        app.route({ method: ["GET", "POST"], url: "/", ...mark, handler: ok });
        expect(await askTimes(app, 2)).toEqual([200, 200]);
        expect(await askTimes(app, 1, "/", "POST")).toEqual([429]);
        expect((await limits.inspect({ open: me })).open?.left).toBe(1);
      },
    );

    it("holds beside the mark of a second limiter when another plugin replaces its config afterwards", async () => {
      const [a, b] = [
        watchLimits({ first: rate(1, minute) }),
        watchLimits({ second: rate(9, minute) }),
      ];
      const [one, two] = [fastifyLimiter(a.limits), fastifyLimiter(b.limits)];
      const app = fastify();
      await app.register(one);
      await app.register(two);
      app.addHook("onRoute", (route) => {
        route.config = {};
      });
      app.get("/", { ...one.route({ first: byAddress }), ...two.route({ second: byAddress }) }, ok);
      expect(await askTimes(app, 2)).toEqual(twice);
      expect((await b.limits.inspect({ second: me })).second?.left).toBe(8);
    });

    it("holds once for a copy that another plugin adds under a second address with nothing but its hooks", async () => {
      const { limits } = watchLimits({ perCaller: rate(3, minute) });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter);
      app.addHook("onRoute", ({ method, url, preHandler, handler }) => {
        if (url === "/" && method === "GET")
          app.route({ method, url: "/copy", handler, ...(preHandler && { preHandler }) });
      });
      app.get("/", limiter.route({ perCaller: byAddress }), ok);
      expect(await askTimes(app, 1)).toEqual([200]);
      expect(await askTimes(app, 3, "/copy")).toEqual([200, 200, 429]);
    });

    it("adds up with the other marks of the route: limits, costs and options", async () => {
      const { limits } = watchLimits({
        tokens: rate(10, minute, { counts: "tokens" }),
        credits: rate(10, minute, { counts: "credits" }),
      });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter);
      const marks = {
        ...limiter.route({ tokens: byAddress }, { cost: { tokens: 4 } }),
        ...limiter.route({ credits: byAddress }, { cost: () => ({ credits: 3 }) }),
      };
      app.get("/", marks, ok);
      expect(await askTimes(app, 1)).toEqual([200]);
      expect(await limits.inspect({ tokens: me, credits: me })).toMatchObject({
        tokens: { left: 6 },
        credits: { left: 7 },
      });
    });
  });

  describe("two limiters in one app", () => {
    it("are kept apart, one inside the scope of the other and both on one route", async () => {
      const [a, b] = [
        watchLimits({ perCaller: rate(3, minute) }),
        watchLimits({ perCaller: rate(1, minute) }),
      ];
      const [limiterA, limiterB] = [fastifyLimiter(a.limits), fastifyLimiter(b.limits)];
      const app = fastify();
      await app.register(limiterA, { perCaller: byAddress });
      await app.register(async (scope) => {
        await scope.register(limiterB);
        const marks = {
          ...limiterA.route({ perCaller: byAddress }),
          ...limiterB.route({ perCaller: () => "ada" }),
        };
        scope.get("/both", marks, ok);
        scope.get("/", ok);
      });
      expect(await askTimes(app, 2, "/both")).toEqual([200, 429]);
      expect((await a.limits.inspect({ perCaller: me })).perCaller?.left).toBe(1);
      expect((await b.limits.inspect({ perCaller: "ada" })).perCaller?.left).toBe(0);
      expect(await askTimes(app, 2)).toEqual([200, 429]);
    });

    it.each([
      { way: "with nothing above it", isAbove: false },
      { way: "with a line of the app above it", isAbove: true },
    ])("hold in a scope that has registered the other one before, $way", async ({ isAbove }) => {
      const limitTo = (size: number) =>
        fastifyLimiter(watchLimits({ perCaller: rate(size, minute) }).limits);
      const limiter = limitTo(2);
      const app = fastify();
      if (isAbove) await app.register(limiter);
      await app.register(async (scope) => {
        await scope.register(limitTo(9), { perCaller: byAddress });
        scope.get("/", ok);
      });
      await app.register(limiter, { perCaller: byAddress });
      expect(await askTimes(app, 3)).toEqual([200, 200, 429]);
    });

    it("count and know what they hold when each comes from an installed copy of its own", async () => {
      vi.resetModules();
      const copy: typeof import("../src/index.ts") = await import("../src/index.ts");
      expect(copy.fastifyLimiter).not.toBe(fastifyLimiter);
      const [a, b] = [
        watchLimits({ perCaller: rate(3, minute) }),
        watchLimits({ perCaller: rate(2, minute) }),
      ];
      const [limiterA, limiterB] = [fastifyLimiter(a.limits), copy.fastifyLimiter(b.limits)];
      const app = fastify();
      await app.register(limiterA, { perCaller: byAddress });
      await app.register(limiterB, { perCaller: () => "ada" });
      app.get("/", async (request) =>
        [limiterA, limiterB].map(({ held }) => held(request)?.limits.perCaller?.left),
      );
      const answers = [await app.inject("/"), await app.inject("/"), await app.inject("/")];
      expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200, 429]);
      expect(answers.slice(0, 2).map((answer) => answer.json())).toEqual([
        [2, 1],
        [1, 0],
      ]);
    });

    it("know what they hold on a route of a scope that was there before them", async () => {
      const [a, b] = [
        watchLimits({ perCaller: rate(3, minute) }),
        watchLimits({ perCaller: rate(2, minute) }),
      ];
      const [limiterA, limiterB] = [fastifyLimiter(a.limits), fastifyLimiter(b.limits)];
      const app = fastify();
      let scopeBefore: FastifyInstance | undefined;
      await app.register(async (scope) => {
        scopeBefore = scope;
      });
      await app.register(limiterA, { perCaller: byAddress });
      await app.register(limiterB, { perCaller: byAddress });
      scopeBefore?.get("/", async (request) =>
        [limiterA, limiterB].map(({ held }) => held(request)?.limits.perCaller?.left),
      );
      const answer = await app.inject("/");
      expect(answer.json()).toEqual([2, 1]);
    });

    it("don't start when they are made of the same limits, one inside the other, and do side by side", async () => {
      const { limits } = watchLimits({ perCaller: rate(1, minute) });
      const nested = fastify();
      await nested.register(fastifyLimiter(limits), { perCaller: byAddress });
      nested.register(async (scope) => void (await scope.register(fastifyLimiter(limits))));
      await expect(nested.ready()).rejects.toThrow("These limits are registered already");
      const beside = fastify();
      for (const prefix of ["/a", "/b"])
        beside.register(
          async (scope) => {
            await scope.register(fastifyLimiter(limits), { perCaller: byAddress });
            scope.get("/", ok);
          },
          { prefix },
        );
      expect([...(await askTimes(beside, 1, "/a")), ...(await askTimes(beside, 1, "/b"))]).toEqual([
        200, 429,
      ]);
    });
  });

  describe("one limiter in the app and in its scopes", () => {
    const names = { nothing: {}, perCaller: { perCaller: byAddress }, other: { other: byAddress } };
    type Named = keyof typeof names;

    function start() {
      const { limits } = watchLimits({ perCaller: rate(2, minute), other: rate(9, minute) });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      const limit = async (around: FastifyInstance, named: Named) =>
        void (await around.register(limiter, names[named]));
      /** A scope with a route, and with the limiter above it. */
      const addScope = async (around: FastifyInstance, named: Named, url = "/") => {
        await around.register(async (scope) => {
          await limit(scope, named);
          scope.get(url, ok);
        });
      };
      return { app, limits, limiter, limit, addScope };
    }

    const scopeFirst =
      (scope: Named, below: Named) =>
      async ({ app, limit, addScope }: ReturnType<typeof start>) => {
        await addScope(app, scope);
        await limit(app, below);
      };

    const results = {
      "an error": expect.stringMatching(
        /^Move `await app\.register\(limiter\)` above the scope of GET \/, which registers/,
      ),
      "one count": [200, 200, 429],
    };

    it.each<{
      way: string;
      add: (given: ReturnType<typeof start>) => Promise<unknown>;
      gives: keyof typeof results;
    }>([
      {
        way: "a scope that names nothing, then the app",
        add: scopeFirst("nothing", "perCaller"),
        gives: "an error",
      },
      {
        way: "a scope that names the same limit, then the app",
        add: scopeFirst("perCaller", "perCaller"),
        gives: "an error",
      },
      {
        way: "a scope that names another limit, then the app",
        add: scopeFirst("other", "perCaller"),
        gives: "an error",
      },
      {
        way: "a scope with a limit, then the app without one",
        add: scopeFirst("perCaller", "nothing"),
        gives: "an error",
      },
      {
        way: "a scope inside another one, then the app",
        async add({ app, limit, addScope }) {
          await app.register(async (scope) => {
            await limit(scope, "nothing");
            await addScope(scope, "perCaller");
          });
          await limit(app, "nothing");
        },
        gives: "an error",
      },
      {
        way: "a scope inside one with another limiter, then the app",
        async add({ app, limit, addScope }) {
          await app.register(async (scope) => {
            await scope.register(
              fastifyLimiter(watchLimits({ perCaller: rate(9, minute) }).limits),
            );
            await addScope(scope, "perCaller");
          });
          await limit(app, "nothing");
        },
        gives: "an error",
      },
      {
        way: "a scope, then the app with another fastifyLimiter() of the same limits",
        async add({ app, limits, addScope }) {
          await addScope(app, "perCaller");
          await app.register(fastifyLimiter(limits));
        },
        gives: "an error",
      },
      {
        way: "the app, a scope, then the app with one more limit",
        async add({ app, limit, addScope }) {
          await limit(app, "perCaller");
          await addScope(app, "nothing");
          await limit(app, "other");
        },
        gives: "an error",
      },
      {
        way: "the app, a scope inside another one, then that one with one more limit",
        async add({ app, limit, addScope }) {
          await limit(app, "perCaller");
          await app.register(async (scope) => {
            await addScope(scope, "nothing");
            await limit(scope, "other");
          });
        },
        gives: "an error",
      },
      {
        way: "the app, then a scope",
        async add({ app, limit, addScope }) {
          await limit(app, "perCaller");
          await addScope(app, "perCaller");
        },
        gives: "one count",
      },
      {
        way: "the app, a scope, then the app with no other limit",
        async add({ app, limit, addScope }) {
          await limit(app, "perCaller");
          await addScope(app, "other");
          await limit(app, "perCaller");
        },
        gives: "one count",
      },
      {
        way: "the app, a scope that registers two limits one by one, then the app with the second",
        async add({ app, limit }) {
          await limit(app, "perCaller");
          await app.register(async (scope) => {
            await limit(scope, "nothing");
            await limit(scope, "other");
            scope.get("/", ok);
          });
          await limit(app, "other");
        },
        gives: "one count",
      },
      {
        way: "a scope whose route names the limit, then the app without one",
        async add({ app, limiter, limit }) {
          await app.register(async (scope) => {
            await limit(scope, "nothing");
            scope.get("/", limiter.route({ perCaller: byAddress }), ok);
          });
          await limit(app, "nothing");
        },
        gives: "one count",
      },
      {
        way: "a scope with another set of limits, then the app",
        async add({ app, limit }) {
          await app.register(async (scope) => {
            await scope.register(
              fastifyLimiter(watchLimits({ perCaller: rate(9, minute) }).limits),
            );
            scope.get("/", ok);
          });
          await limit(app, "perCaller");
        },
        gives: "one count",
      },
      {
        way: "a scope and one inside, and never the app",
        async add({ app, limit, addScope }) {
          await app.register(async (scope) => {
            await limit(scope, "perCaller");
            await addScope(scope, "perCaller");
          });
        },
        gives: "one count",
      },
      {
        way: "two scopes side by side, and never the app",
        async add({ app, addScope }) {
          await addScope(app, "other", "/other");
          await addScope(app, "perCaller");
        },
        gives: "one count",
      },
    ])("$way: $gives", async ({ add, gives }) => {
      const given = start();
      await add(given);
      const started = given.app.ready().then(
        () => askTimes(given.app, 3),
        (error: Error) => error.message,
      );
      expect(await started).toEqual(results[gives]);
    });

    it("name a scope by its code when the limiter met no route there", async () => {
      const { app, limiter } = start();
      app.register(async function orders(scope) {
        scope.register(limiter, { perCaller: byAddress });
        scope.get("/", ok);
      });
      app.register(limiter, { perCaller: byAddress });
      await expect(app.ready()).rejects.toThrow('above the scope "orders');
    });
  });

  describe("a mark that would do nothing", () => {
    const line = /marked at \/.*which-limits\.test\.ts:\d+/;
    const makeLimiter = () => {
      const watched = watchLimits({ perCaller: rate(1, minute) });
      return { ...watched, limiter: fastifyLimiter(watched.limits) };
    };

    it.each<{ way: string; build: (app: FastifyInstance, limiter: FastifyLimiter) => unknown }>([
      {
        way: "above the limiter",
        build: async (app, limiter) => {
          app.get("/", limiter.route({ perCaller: byAddress }), ok);
          await app.register(limiter);
        },
      },
      {
        way: "above the limiter, for want of an await",
        build: (app, limiter) => {
          app.register(limiter);
          app.get("/", limiter.route({ perCaller: byAddress }), ok);
        },
      },
      {
        way: "beside the scope of a plugin that starts later",
        build: (app, limiter) => {
          app.register(async (scope) => void (await scope.register(limiter)));
          app.get("/", limiter.route({ perCaller: byAddress }), ok);
        },
      },
      {
        way: "`limiter.skip` above the limiter",
        build: async (app, limiter) => {
          app.get("/", limiter.skip, ok);
          await app.register(limiter, { perCaller: byAddress });
        },
      },
    ])("$way keeps the app from starting, and its line is named", async ({ build }) => {
      for (const start of ["ready", "listen", "inject"] as const) {
        const { limiter } = makeLimiter();
        const app = fastify();
        await build(app, limiter);
        const started =
          start === "inject"
            ? app.inject("/")
            : start === "listen"
              ? app.listen({ port: 0 })
              : app.ready();
        await expect(started).rejects.toThrow(line);
        await app.close();
      }
    });

    it("is reported after ten seconds when its app has the limiter in another scope, and after a minute when no app has it", async () => {
      const beside = makeLimiter();
      const app = fastify();
      await app.register(async (scope) => void (await scope.register(beside.limiter)));
      app.get("/", beside.limiter.route({ perCaller: byAddress }), ok);
      await app.ready();
      const never = makeLimiter();
      fastify().get("/", never.limiter.route({ perCaller: byAddress }), ok);
      await pass(10 * SECOND);
      expect(beside.notices).toMatchObject([
        { code: "NOT_USED", limit: "perCaller", route: expect.stringMatching(line) },
      ]);
      expect(never.codes()).toEqual([]);
      await pass(MINUTE);
      expect(never.codes()).toEqual(["NOT_USED"]);
      expect(beside.codes()).toEqual(["NOT_USED"]);
    });

    it("is reported when its own limiter was never registered, although another one on the same route was", async () => {
      const [one, other] = [makeLimiter(), makeLimiter()];
      const app = fastify();
      await app.register(one.limiter);
      const marks = {
        ...one.limiter.route({ perCaller: byAddress }),
        ...other.limiter.route({ perCaller: byAddress }),
      };
      app.get("/", marks, ok);
      await app.ready();
      await pass(MINUTE);
      expect(other.codes()).toEqual(["NOT_USED"]);
      expect(one.codes()).toEqual([]);
    });

    it("is reported when a copy through JSON has lost it", async () => {
      const { limiter, codes } = makeLimiter();
      const app = fastify();
      await app.register(limiter);
      app.get("/", JSON.parse(JSON.stringify(limiter.route({ perCaller: byAddress }))), ok);
      await app.ready();
      await pass(10 * SECOND);
      expect(codes()).toEqual(["NOT_USED"]);
    });

    it("isn't seen in a right app, also with a mark in a constant, one for a later app, and a plain route above", async () => {
      const { limiter, codes } = makeLimiter();
      const [mark, forLater] = [
        limiter.route({ perCaller: byAddress }),
        limiter.route({ perCaller: byAddress }),
      ];
      const app = fastify();
      await app.register(limiter);
      app.get("/", mark, ok);
      app.get("/none", limiter.skip, ok);
      await app.ready();
      const later = fastify();
      await later.register(limiter);
      later.get("/", forLater, ok);
      await later.ready();
      const plain = makeLimiter();
      const above = fastify();
      above.get("/above", ok);
      await above.register(plain.limiter, { perCaller: byAddress });
      above.get("/", plain.limiter.route({ perCaller: byAddress }), ok);
      await above.ready();
      await pass(2 * MINUTE);
      expect([...codes(), ...plain.codes()]).toEqual([]);
    });
  });

  it.each<{ mistake: string; make: (app: FastifyInstance) => unknown; says: string }>([
    {
      mistake: "an unknown limit for all routes",
      make: (app) =>
        app.register(fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits), {
          b: byAddress,
        } as object),
      says: 'There is no limit called "b". The limits are a',
    },
    {
      mistake: "an unknown limit for one route",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits).route({ b: byAddress } as never),
      says: 'There is no limit called "b"',
    },
    {
      mistake: "a name instead of a function",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits).route({ a: "ada" } as never),
      says: '"a" needs a function that names the caller',
    },
    {
      mistake: "a prefix, which Fastify ignores there",
      make: (app) =>
        app.register(fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits), {
          a: byAddress,
          prefix: "/api",
        }),
      says: "Register it inside of a scope that has this prefix",
    },
    {
      mistake: "a level for the log, which Fastify ignores there",
      make: (app) =>
        app.register(fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits), {
          a: byAddress,
          logLevel: "error",
        }),
      says: "Register it inside of a scope that has this logLevel",
    },
    {
      mistake: "the limits before `defineLimits`",
      make: () => fastifyLimiter({ a: rate(1, minute) } as never),
      says: "fastifyLimiter() takes what defineLimits() gives",
    },
    {
      mistake: "nothing at all",
      make: () => fastifyLimiter(undefined as never),
      says: "fastifyLimiter() takes what defineLimits() gives",
    },
    {
      mistake: "a mark without limits",
      make: () => fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits).route(null as never),
      says: "limiter.route() takes the limits of the route",
    },
    {
      mistake: "a mark that names no limit",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute), b: rate(1, minute) }).limits).route(
          {} as never,
        ),
      says: "Name at least one limit, such as { a: (request) => addressKey(request.ip) }. That counts by address, so it also limits visitors who aren't signed in. When the limits for all routes are enough here, leave limiter.route() out",
    },
    {
      mistake: "a mark that names no limit, with options that say nothing",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits).route({}, {
          cost: undefined,
          runWhenCallerLeft: undefined,
        } as object),
      says: "Name at least one limit, such as { a: (request) => addressKey(request.ip) }",
    },
    {
      mistake: "a status in place of `failed`",
      make: () =>
        fastifyLimiter(defineLimits({ a: failures(1, minute) }), { failed: 401 as never }),
      says: "`failed` has to be a function, such as (request, reply) => reply.statusCode === 401",
    },
    {
      mistake: "a text in place of `refuse`",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits, { refuse: "no" as never }),
      says: "`refuse` has to be a function",
    },
    {
      mistake: "a limit with a name that Fastify reads itself",
      make: () => fastifyLimiter(watchLimits({ prefix: rate(1, minute) }).limits),
      says: 'A limit can\'t be called "prefix" here',
    },
    {
      mistake: "failures without saying what one is",
      make: () =>
        fastifyLimiter(defineLimits({ a: failures(1, minute) }), {} as { failed: () => boolean }),
      says: '"a" counts failures, so say what one is',
    },
    {
      mistake: "headers that don't exist",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits, {
          headers: "DRAFT_3" as "X_RATELIMIT",
        }),
      says: 'There is no style of headers called "DRAFT_3"',
    },
    {
      mistake: "headers with a name that every object has",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits, {
          headers: ["toString" as "X_RATELIMIT"],
        }),
      says: 'There is no style of headers called "toString"',
    },
    {
      mistake: "null for headers",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits, { headers: null as never }),
      says: 'There is no style of headers called "null"',
    },
    {
      mistake: "an option with a slip of the pen",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits, { header: true } as object),
      says: 'fastifyLimiter() has no option "header". It has failed, refuse, headers, problemDetails',
    },
    {
      mistake: "null for the options",
      make: () => fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits, null as never),
      says: "fastifyLimiter() takes its options as an object",
    },
    {
      mistake: "an unknown option for one route",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits).route({}, {
          costs: 5,
        } as object),
      says: 'limiter.route() has no option "costs". It has cost, runWhenCallerLeft',
    },
    {
      mistake: "a mark that is spread without calling it",
      make: async (app) => {
        const limiter = fastifyLimiter(watchLimits({ a: rate(1, minute) }).limits);
        await app.register(limiter);
        app.get("/", { ...limiter.route }, async () => "x");
      },
      says: "`...limiter.route` limits nothing without its limits. Write `...limiter.route({ perUser: (request) => request.user.id })`",
    },
    {
      mistake: "a cost in a unit that no limit counts",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(9, minute, { counts: "tokens" }) }).limits).route(
          { a: byAddress },
          { cost: { token: 5 } as never },
        ),
      says: 'No limit counts "token". The units are tokens',
    },
    {
      mistake: "a number for the cost",
      make: () =>
        fastifyLimiter(watchLimits({ a: rate(9, minute, { counts: "tokens" }) }).limits).route(
          { a: byAddress },
          { cost: 5 as never },
        ),
      says: "`cost` names the units, such as { tokens: 5 }, or is a function that does",
    },
  ])("says at the start what is wrong with $mistake", async ({ make, says }) => {
    const app = fastify();
    const start = async () => {
      await make(app);
      await app.ready();
    };
    await expect(start()).rejects.toMatchObject({
      name: "LimitError",
      message: expect.stringContaining(says),
    });
  });

  it("lists every route with its limits and its cost", async () => {
    const { limits } = watchLimits({
      perCaller: rate(5, minute),
      tokens: rate(9, minute, { counts: "tokens" }),
    });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter, { perCaller: byAddress });
    app.get("/things", ok);
    app.post("/ask", limiter.route({ tokens: byAddress }, { cost: { tokens: 3 } }), ok);
    app.put(
      "/ask",
      limiter.route({ tokens: byAddress }, { cost: (_request: FastifyRequest) => ({ tokens: 3 }) }),
      ok,
    );
    app.get("/health", limiter.skip, ok);
    app.head("/files", ok);
    app.get("/images", { exposeHeadRoute: false }, ok);
    app.head("/images", limiter.skip, ok);
    await app.register(async (scope) => {
      await scope.register(limiter, { tokens: byAddress });
      scope.get("/inside", ok);
    });
    await app.ready();
    expect(listRoutes(limits)).toEqual([
      ["GET /things", "perCaller"],
      ["POST /ask", "perCaller, tokens. Costs 3 tokens"],
      ["PUT /ask", "perCaller, tokens. Costs what the request says"],
      ["GET /health", "no limit"],
      ["HEAD /files", "perCaller"],
      ["GET /images", "perCaller"],
      ["HEAD /images", "no limit"],
      ["GET /inside", "perCaller, tokens"],
      ["everything else", "perCaller"],
    ]);
  });

  it.each([
    {
      stands: "in the whole app",
      limited: ["/above", "/below", "/nowhere"],
      says: "everything else",
    },
    {
      stands: "in a scope",
      limited: ["/above", "/below"],
      says: "other routes in the limiter's scope",
    },
  ])(
    "says in one line what holds for a route above the limiter, when that stands $stands",
    async ({ stands, limited, says }) => {
      const { limits } = watchLimits({ perCaller: rate(1, minute) });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      const add = async (scope: FastifyInstance) => {
        scope.get("/above", ok);
        // All requests take the callers of the last one.
        await scope.register(limiter);
        await scope.register(limiter, { perCaller: byAddress });
        scope.get("/below", ok);
      };
      await (stands === "in a scope" ? app.register(add) : add(app));
      const refused = [];
      for (const [index, url] of ["/above", "/below", "/nowhere"].entries()) {
        const from = { url, remoteAddress: `10.0.0.${index}` };
        await app.inject(from);
        if ((await app.inject(from)).statusCode === 429) refused.push(url);
      }
      expect(refused).toEqual(limited);
      expect(listRoutes(limits)).toEqual([
        ["GET /below", "perCaller"],
        [says, "perCaller"],
      ]);
    },
  );

  it.each<{
    where: string;
    build: (app: FastifyInstance, limiter: FastifyLimiter) => unknown;
    says: string[];
  }>([
    {
      where: "in a plugin of its own beside the routes",
      build: async (app, limiter) => {
        await app.register(async (scope) => {
          await scope.register(limiter, { perCaller: byAddress });
        });
        app.get("/", ok);
      },
      says: ["perCaller"],
    },
    {
      where: "once more in a plugin of its own, with another limit",
      build: async (app, limiter) => {
        await app.register(limiter, { perCaller: byAddress });
        await app.register(async (scope) => {
          await scope.register(limiter, { perUser: byAddress });
        });
        app.get("/", ok);
      },
      says: ["perUser"],
    },
    {
      where: "around a scope that has routes",
      build: (app, limiter) =>
        app.register(async (scope) => {
          await scope.register(limiter, { perCaller: byAddress });
          await scope.register(async (inner) => {
            await inner.register(limiter, { perUser: byAddress });
            inner.get("/", ok);
          });
        }),
      says: [],
    },
    {
      where: "below the only route of the app",
      build: async (app, limiter) => {
        app.get("/", ok);
        await app.register(limiter, { perCaller: byAddress });
      },
      says: [],
    },
  ])(
    "reports at the start what was registered $where when no route is there",
    async ({ build, says }) => {
      const { limits, notices } = watchLimits({
        perCaller: rate(1, minute),
        perUser: rate(1, minute),
      });
      const app = fastify();
      await build(app, fastifyLimiter(limits) as FastifyLimiter);
      await app.ready();
      expect(notices).toMatchObject(
        says.map((limit) => ({
          code: "NOT_USED",
          limit,
          message: expect.stringContaining("fastify-plugin"),
        })),
      );
    },
  );

  const limitUnits = () => {
    const watched = watchLimits({
      perCaller: rate(5, minute),
      tokens: rate(100, minute, { counts: "tokens" }),
      cents: rate(100, minute, { counts: "cents" }),
    });
    return { ...watched, limiter: fastifyLimiter(watched.limits) };
  };

  it.each<{
    what: string;
    mark: (limiter: ReturnType<typeof limitUnits>["limiter"]) => object;
    says: string | undefined;
  }>([
    {
      what: "a cost where the route names no limit",
      mark: (limiter) => limiter.route({}, { cost: { tokens: 60 } }),
      says: "counts tokens",
    },
    {
      what: "a cost where its limit counts requests",
      mark: (limiter) => limiter.route({ perCaller: byAddress }, { cost: { tokens: 60 } }),
      says: "counts tokens",
    },
    {
      what: "the one of two costs that its limit doesn't count",
      mark: (limiter) => limiter.route({ cents: byAddress }, { cost: { tokens: 60, cents: 1 } }),
      says: "counts tokens",
    },
    {
      what: "two costs at once",
      mark: (limiter) =>
        limiter.route({ perCaller: byAddress }, { cost: { tokens: 60, cents: 1 } }),
      says: "counts tokens or cents",
    },
    {
      what: "a function for the cost where every limit counts requests",
      mark: (limiter) => limiter.route({ perCaller: byAddress }, { cost: () => ({ tokens: 60 }) }),
      says: "counts a unit",
    },
    {
      what: "no cost that a limit of the route counts",
      mark: (limiter) => limiter.route({ tokens: byAddress }, { cost: { tokens: 60 } }),
      says: undefined,
    },
    {
      what: "no cost that another mark of the route counts",
      mark: (limiter) => ({
        ...limiter.route({ tokens: byAddress }),
        ...limiter.route({}, { cost: { tokens: 60 } }),
      }),
      says: undefined,
    },
    {
      what: "a cost in one of several marks, once, also beside a function",
      mark: (limiter) => ({
        ...limiter.route({ cents: byAddress }, { cost: () => ({ cents: 1 }) }),
        ...limiter.route({}, { cost: { tokens: 60 } }),
        ...limiter.route({}, { cost: { tokens: 70 } }),
      }),
      says: "counts tokens, so",
    },
    {
      what: "no cost that is left open",
      mark: (limiter) =>
        limiter.route({ tokens: byAddress }, { cost: { tokens: 60, cents: undefined as never } }),
      says: undefined,
    },
    {
      what: "no function for the cost where a limit counts a unit, since nobody knows yet what it says",
      mark: (limiter) => limiter.route({ cents: byAddress }, { cost: () => ({ tokens: 60 }) }),
      says: undefined,
    },
  ])("reports at the start $what", async ({ mark, says }) => {
    const { limiter, notices } = limitUnits();
    const app = fastify();
    await app.register(limiter);
    app.get("/", mark(limiter), ok);
    await app.ready();
    expect(notices).toMatchObject(
      says === undefined
        ? []
        : [{ code: "NOT_USED", route: "GET /", message: expect.stringContaining(says) }],
    );
  });

  it("reports no cost at the start that a limit for all routes counts, also when that stands below", async () => {
    const { limiter, notices } = limitUnits();
    const app = fastify();
    await app.register(limiter);
    app.get("/", limiter.route({}, { cost: { tokens: 60 } }), ok);
    await app.register(limiter, { tokens: byAddress });
    await app.ready();
    expect(notices).toEqual([]);
  });

  it("reports a limit that no route has and nobody asks, ten minutes after the start", async () => {
    const one = rate(5, minute);
    const all = { ofAll: one, ofRoute: one, ofOtherApp: one, byHand: one, never: one };
    const { limits, notices } = watchLimits(all);
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter, { ofAll: byAddress });
    app.get("/", limiter.route({ ofRoute: byAddress }), ok);
    const other = fastify();
    await other.register(fastifyLimiter(limits), { ofOtherApp: byAddress });
    await Promise.all([app.ready(), other.ready()]);
    void (await limits.take({ byHand: "ada" })).ok;
    await pass(10 * MINUTE - 1);
    expect(notices).toEqual([]);
    await pass(1);
    expect(notices).toMatchObject([{ code: "NOT_USED", limit: "never" }]);
  });

  it("waits those ten minutes only while an app is open, and keeps no process running", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { limits } = watchLimits({ never: rate(5, minute) });
    const before = vi.getTimerCount();
    const [one, other] = [fastify(), fastify()];
    for (const app of [one, other]) await app.register(fastifyLimiter(limits));
    await Promise.all([one.ready(), other.ready()]);
    const long = timers.mock.calls.flatMap(([, ms], index) =>
      ms === 10 * MINUTE ? [timers.mock.results[index]?.value as NodeJS.Timeout] : [],
    );
    expect(long.map((timer) => timer.hasRef())).toEqual([false]);
    await one.close();
    expect(vi.getTimerCount()).toBe(before + 1);
    await other.close();
    expect(vi.getTimerCount()).toBe(before);
    timers.mockRestore();
  });

  describe("a notice", () => {
    /** Somebody whom a function of the app can't name. */
    async function askForNobody(app: FastifyInstance) {
      await app.register(fastifyLimiter(defineLimits({ perUser: rate(1, minute) })), {
        perUser: () => {
          throw new Error("no user");
        },
      });
      app.get("/", ok);
      await app.inject("/");
    }

    it("goes to the log of the app when it has one, with the line of the app that threw", async () => {
      const lines: string[] = [];
      const stream = { write: (line: string) => void lines.push(line) };
      await askForNobody(fastify({ logger: { level: "warn", stream } }));
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({
          limitwell: expect.objectContaining({ code: "CALLER_MISSING", limit: "perUser" }),
          msg: expect.stringContaining("CALLER_MISSING"),
          err: expect.objectContaining({
            message: "no user",
            stack: expect.stringContaining("which-limits.test.ts"),
          }),
        }),
      ]);
    });

    it.each([
      { what: "without the trace of a lost connection", isLost: true },
      { what: "with the trace of any other error", isLost: false },
    ])("goes to the log of the app $what, and says why", async ({ isLost }) => {
      const lines: string[] = [];
      const stream = { write: (line: string) => void lines.push(line) };
      const why = isLost ? "connect ECONNREFUSED 127.0.0.1:6379" : "OOM command not allowed";
      const error = isLost ? new NoConnection(why) : new Error(why);
      const store = Object.assign(new SlowStore(), { check: () => Promise.reject(error) });
      const app = fastify({ logger: { level: "warn", stream } });
      const limits = defineLimits({ perCaller: rate(1, minute) }, { store });
      await app.register(fastifyLimiter(limits), { perCaller: byAddress });
      app.get("/", ok);
      await app.inject("/");
      const said = lines.map((line) => JSON.parse(line));
      expect(said).toMatchObject([
        { limitwell: { code: "STORE_DOWN" }, msg: expect.stringContaining(why) },
      ]);
      expect(said[0].err?.stack).toEqual(isLost ? undefined : expect.stringContaining(why));
    });

    const address = "https://me:hunter2@host:99999/";

    it.each([
      { what: "`fetch`", ask: () => fetch("https://me:hunter2@host/") },
      { what: "`new URL`", ask: async () => new URL(address) },
      {
        what: "an error around another",
        ask: () =>
          fetch(address).catch((cause) => {
            throw new Error("It didn't count", { cause });
          }),
      },
    ])("goes to the log of the app without the password that $what repeats", async ({ ask }) => {
      const lines: string[] = [];
      const stream = { write: (line: string) => void lines.push(line) };
      const store = Object.assign(new SlowStore(), { check: ask });
      const app = fastify({ logger: { level: "warn", stream } });
      const limits = defineLimits({ perCaller: rate(1, minute) }, { store: store as Store });
      await app.register(fastifyLimiter(limits), { perCaller: byAddress });
      app.get("/", ok);
      await app.inject("/");
      expect(lines).toEqual([expect.stringContaining("STORE_DOWN")]);
      expect(lines[0]).not.toContain("hunter2");
    });

    it("goes to the console when the app has no log", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await askForNobody(fastify());
      expect(warn.mock.calls).toEqual([[expect.stringContaining("CALLER_MISSING")]]);
      warn.mockRestore();
    });
  });
});

type FastifyLimiter = ReturnType<
  typeof fastifyLimiter<{
    perCaller: ReturnType<typeof rate<5>>;
    perUser: ReturnType<typeof rate<5>>;
  }>
>;
