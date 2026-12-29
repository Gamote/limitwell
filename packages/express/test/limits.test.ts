import type { Request, Response } from "express";
import { concurrency, everyone, failures, rate, skip } from "limitwell";
import { afterEach, expect, it, vi } from "vitest";
import { expressLimits, HeaderStyle } from "../src/index.ts";
import {
  byAddress,
  describeEachExpress,
  Listening,
  me,
  minute,
  ok,
  stopTime,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.useRealTimers();
});

describeEachExpress("the limits of an app with $version", ({ express }) => {
  it("hold for what stands below them, and one for its route", async () => {
    const { limits, notices } = watchLimits({ all: rate(3, minute), one: rate(1, minute) });
    const protect = expressLimits(limits);
    const app = express();
    app.get("/health", ok);
    app.use(protect({ all: byAddress }));
    app.get("/", ok);
    app.get("/one", protect({ one: byAddress }), ok);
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
    const protect = expressLimits(limits);
    const app = express();
    app.get("/", protect({ perCaller: byAddress }), ok);
    const tokens = (cost: number) => protect({ tokens: byAddress }, { cost: { tokens: cost } });
    app.get("/large", tokens(101), ok);
    app.get("/closed", protect({ closed: byAddress }), ok);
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
    const protect = expressLimits(limits);
    const [app, outer, inner] = [express(), express.Router(), express.Router()];
    app.use(protect({ all: byAddress, open: byAddress }));
    outer.use(protect({ all: byAddress }));
    inner.get(
      "/:id",
      protect({ all: byAddress, open: byAddress }),
      protect({ all: () => "ada" }),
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
    const protect = expressLimits(limits);
    const app = express();
    app.use(protect({ tokens: byAddress }, { cost: { tokens: 1 } }));
    app.post(
      "/ask",
      express.json(),
      protect({ tokens: byAddress }, { cost: (req) => ({ tokens: req.body.length }) }),
      (req, res) => {
        protect.held(req)?.setCost({ tokens: 40 });
        res.send("ok");
      },
    );
    const { ask } = bind(await Listening.start(app));
    const { status } = await ask("/ask", { method: "POST", body: '{"length":500}' });
    expect(status).toBe(200);
    // Both hold a cost, and the real one replaces each of them.
    expect((await limits.inspect({ tokens: me })).tokens?.left).toBe(1000 - 80);
    expect(notices).toEqual([]);
  });

  it("say where the body of a cost has to be read", async () => {
    const { limits, notices } = watchLimits({ tokens: rate(1000, minute, { counts: "tokens" }) });
    const protect = expressLimits(limits);
    const app = express();
    const cost = (req: Request) => ({ tokens: req.body.size.length });
    app.post("/ask", protect({ tokens: byAddress }, { cost }), express.json(), ok);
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
    const protect = expressLimits(limits);
    const app = express();
    app.get("/free", protect({ perCaller: () => skip }), ok);
    app.get("/shared", protect({ all: () => everyone }), ok);
    const { askTimes } = bind(await Listening.start(app));
    expect(await askTimes(3, "/free")).toEqual([200, 200, 200]);
    expect(await askTimes(2, "/shared")).toEqual([200, 429]);
  });

  it("tell how much is left with every answer, and not with a redirect", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute) });
    const protect = expressLimits(limits, {
      headers: [HeaderStyle.X_RATELIMIT, HeaderStyle.DRAFT_12],
    });
    const app = express();
    app.use(protect({ perCaller: byAddress }));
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

  it("add nothing to an answer that has begun already", async () => {
    const { limits, notices } = watchLimits({ perCaller: rate(1, minute) });
    const protect = expressLimits(limits, { headers: true });
    const app = express();
    app.use((_req, res, next) => {
      res.write("begun");
      // Later than Express would break it off after an error.
      setTimeout(() => res.end(), 5);
      next();
    });
    app.get("/", protect({ perCaller: byAddress }), (_req, res) => {
      res.write(", and let in");
    });
    const { ask } = bind(await Listening.start(app));
    expect(await ask("/")).toMatchObject({ status: 200, body: "begun, and let in" });
    expect(await ask("/")).toMatchObject({ status: 200, body: "begun" });
    expect(notices).toEqual([]);
  });

  it("answer as the app says, or in the standard format", async () => {
    const { limits, notices } = watchLimits({ perCaller: rate(1, minute) });
    const own = expressLimits(limits, {
      refuse: ({ limit }, req, res) => {
        if (req.path === "/own") res.status(420).send(`no more ${limit}`);
      },
    });
    const standard = expressLimits(limits, { problemDetails: true });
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

  it("hand an error of `refuse` to the error handler of the app", async () => {
    const { limits } = watchLimits({ perCaller: rate(1, minute) });
    const protect = expressLimits(limits, {
      refuse: async () => {
        throw new Error("no template");
      },
    });
    const app = express();
    app.get("/", protect({ perCaller: byAddress }), ok);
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
    const protect = expressLimits(limits);
    const call = protect as unknown as (...all: unknown[]) => unknown;
    expect(() => call({})).toThrow("leave protect() out");
    expect(() => call({}, { cost: { tokens: 5 } })).toThrow("leave protect() out");
    expect(() => call({ perCalle: byAddress })).toThrow("perCalle");
    expect(() => call({ perCaller: "ada" })).toThrow("(request) => ");
    expect(() => call({ perCaller: byAddress }, { costs: 1 })).toThrow('no option "costs"');
    const attempts = watchLimits({ logins: failures(5, minute) }).limits;
    const build = expressLimits as unknown as (...all: unknown[]) => unknown;
    expect(() => build(attempts)).toThrow("failed: (req, res) => res.statusCode === 401");
    expect(() => build({})).toThrow("expressLimits(defineLimits(");
    expect(notices).toEqual([]);
    call({ perCaller: byAddress }, { cost: { tokens: 5 } });
    expect(notices).toMatchObject([
      { code: "NOT_USED", message: expect.stringContaining("no limit beside it counts tokens") },
    ]);
  });

  it("say after ten minutes which of them no line of the app names", async () => {
    stopTime();
    const { limits, notices } = watchLimits({ used: rate(1, minute), never: rate(1, minute) });
    const protect = expressLimits(limits);
    express().use(protect({ used: byAddress }));
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(notices).toMatchObject([{ code: "NOT_USED", limit: "never" }]);
  });

  it("say so when `protect` is used without its limits", async () => {
    const { limits } = watchLimits({ perCaller: rate(1, minute) });
    const app = express();
    app.use(expressLimits(limits) as unknown as ReturnType<typeof express.json>);
    app.use((error: Error, _req: Request, res: Response, _next: unknown) => {
      res.status(500).send(error.message);
    });
    app.get("/", ok);
    const { ask } = bind(await Listening.start(app));
    expect((await ask("/")).body).toContain("app.use(protect({ perUser:");
  });
});

/** So that a test can take them apart. */
function bind(listening: Listening) {
  return {
    ask: listening.ask.bind(listening),
    askTimes: listening.askTimes.bind(listening),
  };
}
