import type { Request, Response } from "express";
import { concurrency, everyone, failures, rate, skip } from "limitwell";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expressLimiter, HeaderStyle } from "../src/index.ts";
import {
  byAddress,
  describeEachExpress,
  Listening,
  me,
  minute,
  ok,
  settle,
  stopTime,
  until,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.useRealTimers();
});

describeEachExpress("the limits of an app with $version", ({ express }) => {
  it("hold for what stands below them, and one for its route", async () => {
    const { limits, notices } = watchLimits({ all: rate(3, minute), one: rate(1, minute) });
    const limiter = expressLimiter(limits);
    const app = express();
    app.get("/health", ok);
    app.use(limiter({ all: byAddress }));
    app.get("/", ok);
    app.get("/one", limiter({ one: byAddress }), ok);
    const { askTimes, ask } = bind(await Listening.start(app));
    expect(await askTimes(2, "/one")).toEqual([200, 429]);
    expect(await askTimes(2, "/")).toEqual([200, 429]);
    // One that leads nowhere counts too.
    expect((await ask("/nowhere")).status).toBe(429);
    expect((await ask("/health")).status).toBe(200);
    expect(notices).toEqual([]);
  });

  it("answer with a status that fits, a time and a reason", async () => {
    const { limits } = watchLimits({
      perCaller: rate(1, minute),
      tokens: rate(100, minute, { counts: "tokens" }),
      closed: rate(0, minute),
    });
    const limiter = expressLimiter(limits);
    const app = express();
    app.get("/", limiter({ perCaller: byAddress }), ok);
    const tokens = (cost: number) => limiter({ tokens: byAddress }, { cost: { tokens: cost } });
    app.get("/large", tokens(101), ok);
    app.get("/closed", limiter({ closed: byAddress }), ok);
    const { ask } = bind(await Listening.start(app));
    await ask("/");
    const { status, headers, body } = await ask("/");
    expect([status, headers["content-type"]]).toEqual([429, "application/json; charset=utf-8"]);
    expect(Number(headers["retry-after"])).toBeGreaterThanOrEqual(60);
    expect(JSON.parse(body)).toEqual({
      statusCode: 429,
      error: "Too Many Requests",
      message: "Too many requests. Try again in 60 seconds",
      limit: "perCaller",
      reason: "OVER_LIMIT",
    });
    const large = await ask("/large");
    expect([large.status, large.headers["retry-after"]]).toEqual([413, undefined]);
    expect((await ask("/closed")).status).toBe(403);
    const head = await ask("/", { method: "HEAD" });
    expect([head.status, head.body]).toEqual([429, ""]);
  });

  it("hold in routers inside of routers, and count once for the same caller", async () => {
    const { limits, notices } = watchLimits({ all: rate(100, minute), open: concurrency(1) });
    const limiter = expressLimiter(limits);
    const [app, outer, inner] = [express(), express.Router(), express.Router()];
    app.use(limiter({ all: byAddress, open: byAddress }));
    outer.use(limiter({ all: byAddress }));
    inner.get(
      "/:id",
      limiter({ all: byAddress, open: byAddress }),
      limiter({ all: () => "ada" }),
      ok,
    );
    outer.use("/inner", inner);
    app.use("/outer", outer);
    const { askTimes } = bind(await Listening.start(app));
    expect(await askTimes(3, "/outer/inner/7")).toEqual([200, 200, 200]);
    const { all } = await limits.inspect({ all: me });
    const { all: ofAda } = await limits.inspect({ all: "ada" });
    expect([all?.left, ofAda?.left]).toEqual([97, 97]);
    expect(notices).toEqual([]);
  });

  it("add a cost of the route to what the app counts", async () => {
    const { limits, notices } = watchLimits({ tokens: rate(1000, minute, { counts: "tokens" }) });
    const limiter = expressLimiter(limits);
    const app = express();
    app.use(limiter({ tokens: byAddress }, { cost: { tokens: 1 } }));
    app.post(
      "/ask",
      express.json(),
      limiter({ tokens: byAddress }, { cost: (req) => ({ tokens: req.body.length }) }),
      (req, res) => {
        limiter.held(req)?.setCost({ tokens: 40 });
        res.send("ok");
      },
    );
    const { ask } = bind(await Listening.start(app));
    const { status } = await ask("/ask", { method: "POST", body: '{"length":500}' });
    expect(status).toBe(200);
    await until(async () => (await limits.inspect({ tokens: me })).tokens?.left === 1000 - 40);
    expect(notices).toEqual([]);
  });

  it.each([
    { where: "the later line has more limits", first: ["ofUser"], second: ["ofUser", "ofTeam"] },
    { where: "the first line has more limits", first: ["ofUser", "ofTeam"], second: ["ofUser"] },
    { where: "a line counts something else", first: ["requests"], second: ["ofUser", "ofTeam"] },
    { where: "the lines share none", first: ["ofUser"], second: ["ofTeam"] },
  ] as const)(
    "take the real cost once from each limit, where $where",
    async ({ first, second }) => {
      const tokens = rate(1000, minute, { counts: "tokens" });
      const { limits, notices } = watchLimits({
        ofUser: tokens,
        ofTeam: tokens,
        requests: rate(9, minute),
      });
      const limiter = expressLimiter(limits);
      const name = (names: readonly ("ofUser" | "ofTeam" | "requests")[]) =>
        Object.fromEntries(names.map((one) => [one, byAddress]));
      const cost = { tokens: 5 };
      const app = express();
      app.use(first[0] === "requests" ? limiter(name(first)) : limiter(name(first), { cost }));
      app.get("/", limiter(name(second), { cost }), (req, res) => {
        limiter.held(req)?.setCost({ tokens: 40 });
        res.send("ok");
      });
      const { ask } = bind(await Listening.start(app));
      await ask("/");
      const left = async () => {
        const { ofUser, ofTeam } = await limits.inspect({ ofUser: me, ofTeam: me });
        return [ofUser?.left, ofTeam?.left];
      };
      await until(async () => (await left()).every((one) => one === 1000 - 40));
      expect(notices).toEqual([]);
    },
  );

  it("take the real cost from each caller that one limit has counted", async () => {
    const { limits, codes } = watchLimits({ tokens: rate(1000, minute, { counts: "tokens" }) });
    const limiter = expressLimiter(limits);
    const cost = { tokens: 5 };
    const app = express();
    app.use(limiter({ tokens: byAddress }, { cost }));
    app.get("/", limiter({ tokens: () => "ada" }, { cost }), (req, res) => {
      const held = limiter.held(req);
      held?.setCost({ tokens: 40 });
      held?.setCost({ tokenz: 1 } as never);
      held?.setCost(null as never);
      res.send("ok");
    });
    const { ask } = bind(await Listening.start(app));
    await ask("/");
    for (const tokens of [me, "ada"])
      await until(async () => (await limits.inspect({ tokens })).tokens?.left === 1000 - 40);
    expect(new Set(codes())).toEqual(new Set(["COST_UNUSABLE"]));
  });

  it("say where the body of a cost has to be read", async () => {
    const { limits, notices } = watchLimits({ tokens: rate(1000, minute, { counts: "tokens" }) });
    const limiter = expressLimiter(limits);
    const app = express();
    const cost = (req: Request) => ({ tokens: req.body.size.length });
    app.post("/ask", limiter({ tokens: byAddress }, { cost }), express.json(), ok);
    const { ask } = bind(await Listening.start(app));
    await ask("/ask", { method: "POST", body: "{}" });
    expect(notices).toMatchObject([
      {
        code: "COST_UNUSABLE",
        route: "POST /ask",
        message: expect.stringContaining("express.json()"),
      },
    ]);
  });

  it("leave a caller out, and count all as one", async () => {
    const { limits } = watchLimits({ all: rate(1, minute), perCaller: rate(1, minute) });
    const limiter = expressLimiter(limits);
    const app = express();
    app.get("/free", limiter({ perCaller: () => skip }), ok);
    app.get("/shared", limiter({ all: () => everyone }), ok);
    const { askTimes } = bind(await Listening.start(app));
    expect(await askTimes(3, "/free")).toEqual([200, 200, 200]);
    expect(await askTimes(2, "/shared")).toEqual([200, 429]);
  });

  it("tell how much is left with every answer, and not with a redirect", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute) });
    const limiter = expressLimiter(limits, {
      headers: [HeaderStyle.X_RATELIMIT, HeaderStyle.DRAFT_12],
    });
    const app = express();
    app.use(limiter({ perCaller: byAddress }));
    app.get("/", ok);
    app.get("/moved", (_req, res) => res.redirect("/"));
    const { ask } = bind(await Listening.start(app));
    const { headers } = await ask("/");
    expect(headers).toMatchObject({
      "x-ratelimit-limit": "5",
      "x-ratelimit-remaining": "4",
      ratelimit: expect.stringContaining('"perCaller";a=4'),
      "ratelimit-policy": '"perCaller";q=5;w=60',
    });
    const moved = await ask("/moved");
    expect(moved.status).toBe(302);
    expect(moved.headers["ratelimit"]).toBeUndefined();
  });

  it("name each limit once in the headers, with the caller who has less left", async () => {
    const headers = HeaderStyle.DRAFT_12;
    const { limits } = watchLimits({ all: rate(5, minute) });
    const more = watchLimits({ ALL: rate(9, minute) });
    const app = express();
    const limiter = expressLimiter(limits, { headers });
    app.use(limiter({ all: () => "ada" }));
    app.use(expressLimiter(more.limits, { headers })({ ALL: byAddress }));
    app.get("/", limiter({ all: byAddress }), ok);
    const { ask } = bind(await Listening.start(app));
    await limits.take({ all: "ada" });
    expect((await ask("/")).headers).toMatchObject({
      ratelimit: expect.stringMatching(/^"all";a=3;w=\d+$/),
      "ratelimit-policy": '"all";q=5;w=60',
    });
  });

  it("say nothing in a redirect below others that show different headers", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute) });
    const more = watchLimits({ perVisitor: rate(5, minute) });
    const app = express();
    app.use(expressLimiter(limits, { headers: true })({ perCaller: byAddress }));
    const headers = HeaderStyle.DRAFT_12;
    app.use(expressLimiter(more.limits, { headers })({ perVisitor: byAddress }));
    app.get("/", (_req, res) => res.redirect("/home"));
    const { ask } = bind(await Listening.start(app));
    const answer = await ask("/");
    expect(answer.headers["x-ratelimit-limit"]).toBe("5");
    expect(answer.headers["ratelimit"]).toBeUndefined();
  });

  it("add nothing to an answer that has begun already", async () => {
    const { limits, notices } = watchLimits({ perCaller: rate(1, minute) });
    const limiter = expressLimiter(limits, { headers: true });
    const app = express();
    app.use((_req, res, next) => {
      res.write("begun");
      // Later than Express would break it off after an error.
      setTimeout(() => res.end(), 5);
      next();
    });
    app.get("/", limiter({ perCaller: byAddress }), (_req, res) => {
      res.write(", and let in");
    });
    const { ask } = bind(await Listening.start(app));
    expect(await ask("/")).toMatchObject({ status: 200, body: "begun, and let in" });
    expect(await ask("/")).toMatchObject({ status: 200, body: "begun" });
    expect(notices).toEqual([]);
  });

  it("answer as the app says, or in the standard format", async () => {
    const { limits, notices } = watchLimits({ perCaller: rate(1, minute) });
    const own = expressLimiter(limits, {
      refuse: ({ limit }, req, res) => {
        if (req.path === "/own") res.status(420).send(`no more ${limit}`);
      },
    });
    const standard = expressLimiter(limits, { problemDetails: true });
    const app = express();
    app.get(["/own", "/default"], own({ perCaller: byAddress }), ok);
    app.get("/standard", standard({ perCaller: byAddress }), ok);
    const { ask } = bind(await Listening.start(app));
    await ask("/own");
    expect(await ask("/own")).toMatchObject({ status: 420, body: "no more perCaller" });
    expect((await ask("/default")).status).toBe(429);
    const problem = await ask("/standard");
    expect(problem.headers["content-type"]).toBe("application/problem+json");
    expect(JSON.parse(problem.body)).toMatchObject({ status: 429, limit: "perCaller" });
    expect(notices).toEqual([]);
  });

  describe.each([
    { when: "at once", size: rate(0, minute) },
    { when: "after a question to the store", size: concurrency(0) },
  ])("refused $when", ({ size }) => {
    it.each<{ what: string; answer: (res: Response) => void; status: number; body: string }>([
      {
        what: "a page",
        answer: (res) => res.status(420).render("test-app"),
        status: 420,
        body: "Later",
      },
      {
        what: "a page that isn't there",
        answer: (res) => res.status(420).render("nowhere"),
        status: 500,
        body: "Failed to lookup view",
      },
      {
        what: "a file",
        answer: (res) => res.status(420).sendFile(import.meta.filename),
        status: 420,
        body: "import",
      },
      {
        what: "a file that isn't there",
        answer: (res) => res.status(420).sendFile(`${import.meta.filename}.gone`),
        status: 500,
        body: "ENOENT",
      },
    ])("answer once, and with $what of the app", async ({ answer, status, body }) => {
      const { limits, notices } = watchLimits({ perCaller: size });
      const limiter = expressLimiter(limits, { refuse: (_refused, _req, res) => answer(res) });
      const app = express();
      app.engine("ts", (_file, _options, callback) => {
        setImmediate(() => callback(null, "Later"));
      });
      app.set("views", import.meta.dirname);
      app.set("view engine", "ts");
      app.get("/", limiter({ perCaller: byAddress }), ok);
      app.use((error: Error, _req: Request, res: Response, _next: unknown) => {
        res.status(500).send(error.message);
      });
      const { ask } = bind(await Listening.start(app));
      const answered = await ask("/");
      expect(answered.status).toBe(status);
      expect(answered.body).toContain(body);
      await settle();
      expect(notices).toEqual([]);
    });
  });

  it.each([undefined, null, "route", "router"])(
    "never go on when `refuse` rejects with %s",
    async (thrown) => {
      const { limits } = watchLimits({ perCaller: rate(0, minute) });
      const limiter = expressLimiter(limits, { refuse: () => Promise.reject(thrown) });
      const ran: string[] = [];
      const app = express();
      app.set("env", "test");
      app.get("/", limiter({ perCaller: byAddress }), () => void ran.push("the handler"));
      app.use(() => void ran.push("what stands below"));
      const { ask } = bind(await Listening.start(app));
      expect((await ask("/")).status).toBe(500);
      expect(ran).toEqual([]);
    },
  );

  it("hand an error of `refuse` to the error handler of the app", async () => {
    const { limits } = watchLimits({ perCaller: rate(1, minute) });
    const limiter = expressLimiter(limits, {
      refuse: async () => {
        throw new Error("no template");
      },
    });
    const app = express();
    app.get("/", limiter({ perCaller: byAddress }), ok);
    app.use((error: Error, _req: Request, res: Response, _next: unknown) => {
      res.status(500).send(error.message);
    });
    const { ask } = bind(await Listening.start(app));
    await ask("/");
    expect(await ask("/")).toMatchObject({ status: 500, body: "no template" });
  });

  it("refuse a mistake when the app starts, in words of Express", () => {
    const { limits, notices } = watchLimits({
      perCaller: rate(1, minute),
      tokens: rate(9, minute, { counts: "tokens" }),
    });
    const limiter = expressLimiter(limits);
    const call = limiter as unknown as (...all: unknown[]) => unknown;
    expect(() => call({})).toThrow("{ perCaller: (req) => addressKey(req.ip) }");
    expect(() => call({}, { cost: { tokens: 5 } })).toThrow("leave limiter() out");
    expect(() => call({ perCalle: byAddress })).toThrow("perCalle");
    expect(() => call({ perCaller: "ada" })).toThrow("(req) => req.user.id");
    expect(() => call({ perCaller: byAddress }, { costs: 1 })).toThrow('no option "costs"');
    const attempts = watchLimits({ logins: failures(5, minute) }).limits;
    const build = expressLimiter as unknown as (...all: unknown[]) => unknown;
    expect(() => build(attempts)).toThrow("failed: (req, res) => res.statusCode === 401");
    expect(() => build({})).toThrow("expressLimiter(defineLimits(");
    const twins = watchLimits({ perUser: rate(1, minute), PERUSER: rate(1, minute) }).limits;
    expect(() => build(twins, { headers: HeaderStyle.DRAFT_12 })).toThrow("Rename one of them");
    expect(notices).toEqual([]);
    call({ perCaller: byAddress }, { cost: { tokens: 5 } });
    expect(notices).toMatchObject([
      { code: "NOT_USED", message: expect.stringContaining("no limit beside it counts tokens") },
    ]);
  });

  it("say after ten minutes which of them no line of the app names", async () => {
    stopTime();
    const { limits, notices } = watchLimits({ used: rate(1, minute), never: rate(1, minute) });
    const limiter = expressLimiter(limits);
    express().use(limiter({ used: byAddress }));
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(notices).toMatchObject([{ code: "NOT_USED", limit: "never" }]);
  });

  it("say so when `limiter` is used without its limits", async () => {
    const { limits } = watchLimits({ perCaller: rate(1, minute) });
    const app = express();
    app.use(expressLimiter(limits) as unknown as ReturnType<typeof express.json>);
    app.use((error: Error, _req: Request, res: Response, _next: unknown) => {
      res.status(500).send(error.message);
    });
    app.get("/", ok);
    const { ask } = bind(await Listening.start(app));
    expect((await ask("/")).body).toContain("app.use(limiter({ perUser:");
  });
});

/** So that a test can take them apart. */
function bind(listening: Listening) {
  return {
    ask: listening.ask.bind(listening),
    askTimes: listening.askTimes.bind(listening),
  };
}
