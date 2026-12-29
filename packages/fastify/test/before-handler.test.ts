import type { FastifyReply, FastifyRequest } from "fastify";
import { concurrency, everyone, failures, rate } from "limitwell";
import { expect, it } from "vitest";
import { beforeHandler, fastifyLimiter } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, settle, until } from "./moved-time.ts";
import { byAddress, describeEachFastify, me, watchLimits } from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

const quarter = { minutes: 15 } as const;
const waits = (seconds: number, perCaller = 100) => ({
  overLimit: { waitUpTo: { seconds }, maxWaiting: { perCaller } },
});

interface SignIn {
  readonly email: string;
  readonly password: string;
}

const readSignIn = ({ body }: FastifyRequest) => body as SignIn;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (all: readonly unknown[], one: unknown) => all.filter((each) => each === one).length;
const failed = (_request: FastifyRequest, reply: FastifyReply) => reply.statusCode === 401;

describeEachFastify(
  "a sign-in with a limit for its address and one for its account, with $version",
  ({ fastify }) => {
    async function openSignIn(perAddress = failures(20, quarter)) {
      const { limits } = watchLimits({ perAddress, perAccount: failures(5, quarter) });
      const limiter = fastifyLimiter(limits, { failed });
      const app = fastify();
      await app.register(limiter);
      const perAccount = beforeHandler((request) => readSignIn(request).email);
      const ask = async (email: string, password: string) => {
        const payload = { email, password };
        return (await app.inject({ method: "POST", url: "/", payload })).statusCode;
      };
      const left = async () => (await limits.inspect({ perAddress: me })).perAddress?.left;
      return { app, ask, left, mark: limiter.route({ perAddress: byAddress, perAccount }) };
    }

    it("lets others behind the same address in while guesses wait at one account", async () => {
      const { app, ask, left, mark } = await openSignIn();
      const check = new Work();
      app.post("/", mark, async (request, reply) => {
        await check.run();
        return readSignIn(request).password === "right" ? "in" : reply.code(401).send("no");
      });
      const guesses = Array.from({ length: 300 }, () => ask("mallory", "guess"));
      await until(() => check.open === 5);
      await settle();
      const colleagues = Array.from({ length: 15 }, (_, i) => ask(`colleague ${i}`, "right"));
      await until(() => check.open === 20);
      check.end();
      expect(new Set(await Promise.all(colleagues))).toEqual(new Set([200]));
      const answers = await Promise.all(guesses);
      expect([count(answers, 401), count(answers, 429)]).toEqual([5, 295]);
      expect(await left()).toBe(15);
    });

    it("keeps its place when its account has room, so a full line refuses nobody who was in, and all go in order", async () => {
      const { app, ask, mark } = await openSignIn(failures(4, quarter, waits(10, 26)));
      const begun: string[] = [];
      app.addHook("preHandler", async () => sleep(20));
      app.post("/", mark, async (request) => {
        begun.push(readSignIn(request).email);
        await sleep(60);
        return "in";
      });
      const names = Array.from({ length: 30 }, (_, i) => `colleague ${i}`);
      const answers: Promise<number>[] = [];
      for (const name of names) {
        answers.push(ask(name, "right"));
        await pass(1);
      }
      await pass(SECOND);
      expect(new Set(await Promise.all(answers))).toEqual(new Set([200]));
      expect(begun).toEqual(names);
    });

    it("is checked by a hook only with a place that it keeps, so no more guesses get an answer than may fail", async () => {
      const { app, ask, mark } = await openSignIn();
      let checked = 0;
      const isRight = new WeakMap<FastifyRequest, boolean>();
      app.addHook("preHandler", async (request) => {
        checked += 1;
        await sleep(5);
        isRight.set(request, readSignIn(request).password === "right");
      });
      app.post("/", mark, async (request, reply) =>
        isRight.get(request) ? "in" : reply.code(401).send("no"),
      );
      const guesses = Array.from({ length: 300 }, (_, i) => ask(`account ${i}`, "guess"));
      await pass(3 * SECOND);
      expect(count(await Promise.all(guesses), 401)).toBe(20);
      expect(checked).toBe(20);
    });

    it("counts at its address when the app says no while it waits at its account", async () => {
      const { app, ask, left, mark } = await openSignIn();
      const check = new Work();
      app.addHook("preHandler", async (request, reply) => {
        if (readSignIn(request).password === "guess")
          setTimeout(() => reply.code(401).send("no"), 100);
      });
      app.post("/", mark, check.run);
      const first = Array.from({ length: 5 }, () => ask("ada", "right"));
      await until(() => check.open === 5);
      const guess = ask("ada", "guess");
      await settle();
      await pass(100);
      expect(await guess).toBe(401);
      check.end();
      await Promise.all(first);
      await settle();
      expect(await left()).toBe(19);
    });
  },
);

describeEachFastify(
  "a question with a cost and a limit on open work, with $version",
  ({ fastify }) => {
    /** 40,000 tokens a minute, 2 answers at once, and an estimate of 4,000 tokens. */
    async function openChat(atOnce = concurrency(2)) {
      const tokens = rate(40_000, { minutes: 1 }, { counts: "tokens" });
      const { limits } = watchLimits({ tokens, atOnce });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter);
      const work = new Work();
      const cost = { tokens: 4000 };
      app.post(
        "/",
        limiter.route({ tokens: byAddress, atOnce: byAddress }, { cost }),
        async (request) => {
          await work.run();
          limiter.held(request)?.setCost({ tokens: 500 });
          return "answer";
        },
      );
      const ask = async () =>
        (await app.inject({ method: "POST", url: "/", payload: {} })).statusCode;
      const left = async () => (await limits.inspect({ tokens: me })).tokens?.left;
      return { ask, left, work };
    }

    it("works out its cost once, when the limit is asked that counts it", async () => {
      const tokens = rate(40_000, { minutes: 1 }, { counts: "tokens" });
      const [perCaller, perHour] = [rate(5, { minutes: 1 }), rate(50, { hours: 1 })];
      const { limits } = watchLimits({ perCaller, perHour, tokens });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter, { perCaller: byAddress, perHour: byAddress });
      const bodies: unknown[] = [];
      const cost = ({ body }: FastifyRequest) => {
        bodies.push(body);
        return { tokens: 4000 };
      };
      const mark = limiter.route({ tokens: beforeHandler(byAddress) }, { cost });
      app.post("/", mark, async () => "answer");
      await app.inject({ method: "POST", url: "/", payload: { text: "hello" } });
      expect(bodies).toEqual([{ text: "hello" }]);
    });

    it("costs nothing when it is refused right before the handler", async () => {
      const { ask, left, work } = await openChat();
      const answered = [ask(), ask()];
      await until(() => work.open === 2);
      expect(await Promise.all([ask(), ask(), ask()])).toEqual([429, 429, 429]);
      await settle();
      expect(await left()).toBe(32_000);
      work.end();
      expect(await Promise.all(answered)).toEqual([200, 200]);
      await settle();
      expect(await left()).toBe(39_000);
    });

    it("takes no tokens from others while it waits, and costs what it did in the end", async () => {
      const { ask, left, work } = await openChat(concurrency(2, waits(5)));
      const answers: Promise<number>[] = [];
      for (let i = 0; i < 15; i++) {
        answers.push(ask());
        await settle();
      }
      expect(await left()).toBe(32_000);
      for (let begun = 2; begun < 17; begun += 2) {
        await until(() => work.begun === Math.min(begun, 15));
        work.end();
      }
      expect(new Set(await Promise.all(answers))).toEqual(new Set([200]));
      await settle();
      expect(await left()).toBe(32_500);
    });
  },
);

describeEachFastify(
  "open work that a limit for everyone counts on arrival, with $version",
  ({ fastify }) => {
    it("goes on while its request waits for its user, so no more runs at once than may", async () => {
      const { limits } = watchLimits({
        open: concurrency(2, waits(30)),
        perUser: rate(2, { seconds: 1 }, waits(30)),
      });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter);
      let now = 0;
      let most = 0;
      app.addHook("onRequest", async () => {
        now += 1;
        most = Math.max(most, now);
      });
      app.addHook("onResponse", async () => {
        now -= 1;
      });
      app.get(
        "/",
        limiter.route({ open: () => everyone, perUser: beforeHandler(byAddress) }),
        async () => {
          await sleep(30);
          return "x";
        },
      );
      const answers = Array.from({ length: 8 }, async () => (await app.inject("/")).statusCode);
      await pass(10 * SECOND);
      expect(new Set(await Promise.all(answers))).toEqual(new Set([200]));
      expect(most).toBe(2);
    });
  },
);

describeEachFastify(
  "a user named on arrival and a limit that all share right before the handler, with $version",
  ({ fastify }) => {
    it("lets only so many requests of that user wait there", async () => {
      const perUser = rate(100, { minutes: 1 });
      const { limits } = watchLimits({ perUser, model: concurrency(1, waits(10, 1)) });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter);
      const who = {
        perUser: ({ headers }: FastifyRequest) => String(headers["x-user"]),
        model: beforeHandler(() => everyone),
      };
      const work = new Work();
      app.post("/", limiter.route(who), work.run);
      const ask = async (user: string) =>
        (await app.inject({ method: "POST", url: "/", headers: { "x-user": user } })).statusCode;
      const first = ask("cy");
      await until(() => work.open === 1);
      const waiting = ask("ada");
      await settle();
      expect(await ask("ada")).toBe(429);
      const other = ask("bob");
      await settle();
      for (const nth of [1, 2, 3]) {
        await until(() => work.begun === nth);
        work.end();
      }
      expect(await Promise.all([first, waiting, other])).toEqual([200, 200, 200]);
    });

    const known = [
      { when: "at once", model: () => everyone },
      { when: "right before the handler", model: beforeHandler(() => everyone) },
    ];
    const settings = [
      { says: "nothing", more: {}, answers: [200, 200, 200], told: ["CALLER_UNCLEAR"] },
      { says: "`perUser`", more: { callerFrom: "perUser" }, answers: [200, 200, 429], told: [] },
    ] as const;
    it.each(known.flatMap((one) => settings.map((other) => ({ ...one, ...other }))))(
      "counts an address from all routes as well, and warns once, when `callerFrom` says $says and the shared limit is asked $when",
      async ({ model, more, answers, told }) => {
        const minute = { minutes: 1 };
        const overLimit = { ...waits(10, 1).overLimit, ...more };
        const { limits, codes } = watchLimits({
          perAddress: rate(100, minute),
          perUser: rate(100, minute),
          model: concurrency(1, { overLimit }),
        });
        const limiter = fastifyLimiter(limits);
        const app = fastify();
        await app.register(limiter, { perAddress: byAddress });
        const perUser = ({ headers }: FastifyRequest) => String(headers["x-user"]);
        app.post("/", limiter.route({ perUser, model }), () => sleep(100));
        const ask = async (user: string, remoteAddress: string) => {
          const about = { headers: { "x-user": user }, remoteAddress };
          return (await app.inject({ method: "POST", url: "/", ...about })).statusCode;
        };
        const asked: Promise<number>[] = [];
        const sent = [
          { user: "cy", address: "192.0.2.1" },
          { user: "ada", address: "192.0.2.2" },
          { user: "ada", address: "192.0.2.3" },
        ];
        for (const { user, address } of sent) {
          asked.push(ask(user, address));
          await pass(1);
        }
        await pass(SECOND);
        expect(await Promise.all(asked)).toEqual(answers);
        expect(codes()).toEqual(told);
      },
    );
  },
);
