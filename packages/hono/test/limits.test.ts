import { type Context, Hono as NewestHono } from "hono";
import { hc } from "hono/client";
import { validator } from "hono/validator";
import { concurrency, everyone, failures, rate, skip } from "limitwell";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeaderStyle, honoLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachHono,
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

/** As an app writes it that has a validator above. */
const readLength = (c: Context) => (c.req.valid("json" as never) as { length: number }).length;

describeEachHono("the limits of an app with $version", ({ Hono }) => {
  it("hold for what stands below them, and one for its route", async () => {
    const { limits, notices } = watchLimits({ all: rate(3, minute), one: rate(1, minute) });
    const limiter = honoLimiter(limits);
    const app = new Hono();
    app.get("/health", ok);
    app.use(limiter({ all: byAddress }));
    app.get("/", ok);
    app.get("/one", limiter({ one: byAddress }), ok);
    const listening = await Listening.start(app);
    expect(await listening.askTimes(2, "/one")).toEqual([200, 429]);
    expect(await listening.askTimes(2, "/")).toEqual([200, 429]);
    // One that leads nowhere counts too.
    expect((await listening.ask("/nowhere")).status).toBe(429);
    expect((await listening.ask("/health")).status).toBe(200);
    expect(notices).toEqual([]);
  });

  it("answer with a status that fits, a time and a reason", async () => {
    const { limits } = watchLimits({
      perCaller: rate(1, minute),
      tokens: rate(100, minute, { counts: "tokens" }),
      closed: rate(0, minute),
    });
    const limiter = honoLimiter(limits);
    const app = new Hono();
    app.get("/", limiter({ perCaller: byAddress }), ok);
    app.get("/large", limiter({ tokens: byAddress }, { cost: { tokens: 101 } }), ok);
    app.get("/closed", limiter({ closed: byAddress }), ok);
    const listening = await Listening.start(app);
    await listening.ask("/");
    const { status, headers, body } = await listening.ask("/");
    expect([status, headers["content-type"]]).toEqual([429, "application/json; charset=utf-8"]);
    expect(Number(headers["retry-after"])).toBeGreaterThanOrEqual(60);
    expect(JSON.parse(body)).toEqual({
      statusCode: 429,
      error: "Too Many Requests",
      message: "Too many requests. Try again in 60 seconds",
      limit: "perCaller",
      reason: "OVER_LIMIT",
    });
    const large = await listening.ask("/large");
    expect([large.status, large.headers["retry-after"]]).toEqual([413, undefined]);
    expect((await listening.ask("/closed")).status).toBe(403);
    const head = await listening.ask("/", { method: "HEAD" });
    expect([head.status, head.body]).toEqual([429, ""]);
  });

  it("hold without a server too, as a test of the app asks", async () => {
    const { limits, notices } = watchLimits({ perUser: rate(1, minute), open: concurrency(1) });
    const limiter = honoLimiter(limits);
    const app = new Hono();
    app.use(limiter({ perUser: () => "ada", open: () => "ada" }));
    app.get("/", ok);
    const [first, second] = [await app.request("/"), await app.request("/")];
    expect([first.status, await first.text(), second.status]).toEqual([200, "ok", 429]);
    expect(notices).toEqual([]);
  });

  it("hold in apps inside of apps, and count once for the same caller", async () => {
    const { limits, notices } = watchLimits({ all: rate(100, minute), open: concurrency(1) });
    const limiter = honoLimiter(limits);
    const [app, outer, inner] = [new Hono(), new Hono(), new Hono()];
    app.use(limiter({ all: byAddress, open: byAddress }));
    outer.use(limiter({ all: byAddress }));
    inner.get(
      "/:id",
      limiter({ all: byAddress, open: byAddress }),
      limiter({ all: () => "ada" }),
      ok,
    );
    outer.route("/inner", inner);
    app.route("/outer", outer);
    const listening = await Listening.start(app);
    expect(await listening.askTimes(3, "/outer/inner/7")).toEqual([200, 200, 200]);
    const { all } = await limits.inspect({ all: me });
    const { all: ofAda } = await limits.inspect({ all: "ada" });
    expect([all?.left, ofAda?.left]).toEqual([97, 97]);
    expect(notices).toEqual([]);
  });

  it("add a cost of the route to what the app counts", async () => {
    const { limits, notices } = watchLimits({ tokens: rate(1000, minute, { counts: "tokens" }) });
    const limiter = honoLimiter(limits);
    const read = validator("json", (body: { length: number }) => body);
    const cost = (c: Context) => ({ tokens: readLength(c) });
    const app = new Hono();
    app.use(limiter({ tokens: byAddress }, { cost: { tokens: 1 } }));
    app.post("/ask", read, limiter({ tokens: byAddress }, { cost }), async (c) => {
      const before = (await limits.inspect({ tokens: me })).tokens?.left;
      limiter.held(c)?.setCost({ tokens: 40 });
      return c.json({ before, body: c.req.valid("json") });
    });
    const listening = await Listening.start(app);
    const { body } = await listening.ask("/ask", { method: "POST", body: '{"length":500}' });
    expect(JSON.parse(body)).toEqual({ before: 1000 - 501, body: { length: 500 } });
    await until(async () => (await limits.inspect({ tokens: me })).tokens?.left === 1000 - 40);
    expect(notices).toEqual([]);
  });

  it("take a cost for all routes also beside a limit on failures", async () => {
    const { limits, notices } = watchLimits({
      tokens: rate(1000, minute, { counts: "tokens" }),
      logins: failures(5, minute),
    });
    const limiter = honoLimiter(limits, { failed: (c) => c.res.status === 401 });
    const app = new Hono();
    app.use(limiter({ tokens: byAddress, logins: byAddress }, { cost: { tokens: 5 } }));
    app.get("/", ok);
    const listening = await Listening.start(app);
    await listening.ask("/");
    expect((await limits.inspect({ tokens: me })).tokens?.left).toBe(1000 - 5);
    expect(notices).toEqual([]);
  });

  it("say which route has a cost that can't be used", async () => {
    const { limits, notices } = watchLimits({ tokens: rate(1000, minute, { counts: "tokens" }) });
    const limiter = honoLimiter(limits);
    const cost = (c: Context) => ({ tokens: readLength(c) });
    const app = new Hono();
    app.post("/ask/:id", limiter({ tokens: byAddress }, { cost }), ok);
    const listening = await Listening.start(app);
    await listening.ask("/ask/7", { method: "POST", body: "{}" });
    expect(notices).toMatchObject([
      {
        code: "COST_UNUSABLE",
        route: "POST /ask/:id",
        message: expect.stringContaining("put a validator above the limit"),
      },
    ]);
  });

  it("leave a caller out, and count all as one", async () => {
    const { limits } = watchLimits({ all: rate(1, minute), perCaller: rate(1, minute) });
    const limiter = honoLimiter(limits);
    const app = new Hono();
    app.get("/free", limiter({ perCaller: () => skip }), ok);
    app.get("/shared", limiter({ all: () => everyone }), ok);
    const listening = await Listening.start(app);
    expect(await listening.askTimes(3, "/free")).toEqual([200, 200, 200]);
    expect(await listening.askTimes(2, "/shared")).toEqual([200, 429]);
  });

  it.each<{ how: string; answer: (c: Context, upstream: string) => Response | Promise<Response> }>([
    { how: "Hono's own", answer: (c) => c.text("ok") },
    { how: "a `Response` of the app", answer: () => new Response("ok") },
    { how: "one that `fetch` gave", answer: (_c, upstream) => fetch(upstream) },
    {
      how: "the one of an error handler",
      answer: () => {
        throw new Error("broken");
      },
    },
  ])("tell how much is left with every answer, also with $how", async ({ answer }) => {
    const { limits } = watchLimits({ perCaller: rate(5, minute), open: concurrency(3) });
    const limiter = honoLimiter(limits, {
      headers: [HeaderStyle.X_RATELIMIT, HeaderStyle.DRAFT_12],
    });
    const upstream = new Hono();
    upstream.get("/", ok);
    const { port } = await Listening.start(upstream);
    const app = new Hono();
    app.use(limiter({ perCaller: byAddress }));
    app.get("/", limiter({ open: byAddress }), (c) => answer(c, `http://127.0.0.1:${port}/`));
    app.onError((_error, c) => c.text("ok"));
    const listening = await Listening.start(app);
    const { headers, body } = await listening.ask("/");
    expect(body).toBe("ok");
    expect(headers).toMatchObject({
      "x-ratelimit-limit": "5",
      "x-ratelimit-remaining": "4",
      ratelimit: expect.stringContaining('"perCaller";a=4'),
      "ratelimit-policy": expect.stringContaining('"perCaller";q=5;w=60'),
    });
  });

  it("tell nothing of what is left with a redirect, which a cache may keep", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute) });
    const more = watchLimits({ perVisitor: rate(5, minute) });
    const app = new Hono();
    app.use(honoLimiter(limits, { headers: true })({ perCaller: byAddress }));
    app.use(honoLimiter(more.limits, { headers: HeaderStyle.DRAFT_12 })({ perVisitor: byAddress }));
    app.get("/", (c) => c.redirect("/home"));
    const listening = await Listening.start(app);
    const { status, headers } = await listening.ask("/");
    expect([status, headers["x-ratelimit-limit"]]).toEqual([302, "5"]);
    expect(headers["ratelimit"]).toBeUndefined();
  });

  it("leave the cookies and headers of the app as they are", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute), open: concurrency(1) });
    const app = new Hono();
    app.use(async (c, next) => {
      c.header("x-before", "1");
      await next();
      c.header("x-after", "2");
    });
    app.use(honoLimiter(limits, { headers: true })({ perCaller: byAddress, open: byAddress }));
    app.get("/", (c) => {
      c.header("set-cookie", "a=1", { append: true });
      c.header("set-cookie", "b=2", { append: true });
      return c.json({ is: "ok" }, 201);
    });
    const listening = await Listening.start(app);
    const { status, headers, body } = await listening.ask("/");
    expect([status, body]).toEqual([201, '{"is":"ok"}']);
    expect(headers).toMatchObject({
      "content-type": "application/json",
      "set-cookie": ["a=1", "b=2"],
      "x-before": "1",
      "x-after": "2",
      "x-ratelimit-remaining": "4",
    });
  });

  it("answer as the app says, or in the standard format", async () => {
    const { limits, notices } = watchLimits({ perCaller: rate(1, minute) });
    const own = honoLimiter(limits, {
      refuse: ({ limit }, c) => c.text(`no more ${limit}`, 420 as 429),
    });
    const later = honoLimiter(limits, {
      refuse: async () => new Response("later", { status: 503 }),
    });
    const none = honoLimiter(limits, { refuse: () => undefined });
    const standard = honoLimiter(limits, { problemDetails: true });
    const app = new Hono();
    app.get("/own", own({ perCaller: byAddress }), ok);
    app.get("/later", later({ perCaller: byAddress }), ok);
    app.get("/none", none({ perCaller: byAddress }), ok);
    app.get("/standard", standard({ perCaller: byAddress }), ok);
    const listening = await Listening.start(app);
    await listening.ask("/own");
    expect(await listening.ask("/own")).toMatchObject({ status: 420, body: "no more perCaller" });
    expect(await listening.ask("/later")).toMatchObject({ status: 503, body: "later" });
    const ours = await listening.ask("/none");
    expect(ours.status).toBe(429);
    expect(JSON.parse(ours.body)).toMatchObject({ limit: "perCaller", reason: "OVER_LIMIT" });
    const problem = await listening.ask("/standard");
    expect(problem.headers["content-type"]).toBe("application/problem+json");
    expect(JSON.parse(problem.body)).toMatchObject({ status: 429, limit: "perCaller" });
    expect(notices).toEqual([]);
  });

  describe.each([
    { when: "at once", size: rate(0, minute) },
    { when: "after a question to the store", size: concurrency(0) },
  ])("refused $when", ({ size }) => {
    it("run nothing below them, and show other middleware the answer", async () => {
      const { limits } = watchLimits({ perCaller: size });
      const seen: unknown[] = [];
      const app = new Hono();
      app.use(async (c, next) => {
        await next();
        seen.push(c.res.status);
      });
      app.use(honoLimiter(limits)({ perCaller: byAddress }));
      app.use(async (_c, next) => {
        seen.push("ran");
        await next();
      });
      app.get("/", ok);
      const listening = await Listening.start(app);
      const { status } = await listening.ask("/");
      expect(seen).toEqual([status]);
      expect(status).toBeGreaterThanOrEqual(400);
    });

    it.each([
      {
        what: "an error",
        refuse: () => Promise.reject(new Error("no template")),
        says: "no template",
      },
      { what: "nothing", refuse: () => Promise.reject(), says: "`refuse` threw something" },
    ])("never go on when `refuse` rejects with $what", async ({ refuse, says }) => {
      const { limits } = watchLimits({ perCaller: size });
      const ran: string[] = [];
      const app = new Hono();
      app.get("/", honoLimiter(limits, { refuse })({ perCaller: byAddress }), (c) => {
        ran.push("the handler");
        return c.text("ok");
      });
      app.onError((error, c) => c.text(error.message, 500));
      const listening = await Listening.start(app);
      const { status, body } = await listening.ask("/");
      expect([status, ran]).toEqual([500, []]);
      expect(body).toContain(says);
    });

    it("answer in their own words when `refuse` returns something else than an answer", async () => {
      const { limits, notices } = watchLimits({ perCaller: size });
      const refuse = (() => ({ error: "later" })) as unknown as () => Response;
      const app = new Hono();
      app.get("/", honoLimiter(limits, { refuse })({ perCaller: byAddress }), ok);
      const listening = await Listening.start(app);
      const { body } = await listening.ask("/");
      expect(JSON.parse(body)).toMatchObject({ limit: "perCaller" });
      expect(notices).toMatchObject([
        { message: expect.stringContaining('return c.text("Later", 429)') },
      ]);
    });
  });

  it("refuse a mistake when the app starts, in words of Hono", () => {
    const { limits, notices } = watchLimits({
      perCaller: rate(1, minute),
      tokens: rate(9, minute, { counts: "tokens" }),
    });
    const limiter = honoLimiter(limits);
    const call = limiter as unknown as (...all: unknown[]) => unknown;
    expect(() => call({})).toThrow(
      "{ perCaller: (c) => addressKey(getConnInfo(c).remote.address) }",
    );
    expect(() => call({}, { cost: { tokens: 5 } })).toThrow("leave limiter() out");
    expect(() => call({ perCalle: byAddress })).toThrow("perCalle");
    expect(() => call({ perCaller: "ada" })).toThrow('(c) => c.get("user").id');
    expect(() => call({ perCaller: byAddress }, { costs: 1 })).toThrow('no option "costs"');
    const attempts = watchLimits({ logins: failures(5, minute) }).limits;
    const build = honoLimiter as unknown as (...all: unknown[]) => unknown;
    expect(() => build(attempts)).toThrow("failed: (c) => c.res.status === 401");
    expect(() => build({})).toThrow("honoLimiter(defineLimits(");
    const twins = watchLimits({ perUser: rate(1, minute), PERUSER: rate(1, minute) }).limits;
    expect(() => build(twins, { headers: HeaderStyle.DRAFT_12 })).toThrow("Rename one of them");
    expect(() => build(limits, { refuse: 429 })).toThrow('(refused, c) => c.text("Later", 429)');
    expect(notices).toEqual([]);
    call({ perCaller: byAddress }, { cost: { tokens: 5 } });
    expect(notices).toMatchObject([
      { code: "NOT_USED", message: expect.stringContaining("no limit beside it counts tokens") },
    ]);
  });

  it("say ten minutes after the first request which of them no line of the app names", async () => {
    stopTime();
    const { limits, notices } = watchLimits({
      used: rate(9, minute),
      quiet: rate(1, minute),
      never: rate(1, minute),
    });
    const limiter = honoLimiter(limits);
    const app = new Hono();
    app.use(limiter({ used: () => "ada" }));
    app.get("/nobody-asks", limiter({ quiet: () => "ada" }), ok);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(notices).toEqual([]);
    for (let request = 0; request < 2; request += 1) {
      await app.request("/");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(notices).toMatchObject([{ code: "NOT_USED", limit: "never" }]);
    }
  });

  it("say so when `limiter` is used without its limits", async () => {
    const { limits } = watchLimits({ perCaller: rate(1, minute) });
    const app = new Hono();
    app.use(honoLimiter(limits) as unknown as ReturnType<ReturnType<typeof honoLimiter>>);
    app.get("/", ok);
    app.onError((error, c) => c.text(error.message, 500));
    expect(await (await app.request("/")).text()).toContain("app.use(limiter({ perUser:");
  });

  it("show what is left when they are run by hand, and hold nothing after that", async () => {
    const { limits, notices } = watchLimits({ all: rate(5, minute), open: concurrency(1) });
    const limiter = honoLimiter(limits, { headers: true });
    const app = new Hono();
    app.get("/", async (c) => {
      for (const name of ["bob", "ada"])
        await limiter({ all: () => name, open: () => "ada" })(c, async () => undefined);
      return c.text("ok");
    });
    await limits.take({ all: "ada" });
    const answer = await app.request("/");
    expect([await answer.text(), answer.headers.get("x-ratelimit-remaining")]).toEqual(["ok", "3"]);
    await settle();
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(1);
    expect(notices).toEqual([]);
  });
});

it("Hono's typed client knows the routes behind a limiter", async () => {
  const { limits } = watchLimits({ perCaller: rate(1, minute) });
  const limiter = honoLimiter(limits);
  const app = new NewestHono().get("/users/:id", limiter({ perCaller: () => "ada" }), (c) =>
    c.json({ id: c.req.param("id") }),
  );
  const client = hc<typeof app>("http://app", { fetch: app.request });
  const { id } = await (await client.users[":id"].$get({ param: { id: "7" } })).json();
  expect(id).toBe("7");
});
