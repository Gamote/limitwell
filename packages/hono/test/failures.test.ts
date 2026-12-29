import { once } from "node:events";
import type { Context } from "hono";
import { concurrency, failures, rate } from "limitwell";
import { afterEach, expect, it, vi } from "vitest";
import { honoLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachHono,
  Listening,
  me,
  minute,
  settle,
  until,
  Work,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

type Answering = (c: Context, reason: unknown) => Response;

const failed = (c: Context) => c.res.status === 401;
const login = (password: string) => ({ method: "POST", body: JSON.stringify({ password }) });

describeEachHono("failed attempts with $version", ({ Hono }) => {
  function limitLogins(size = 2) {
    const watched = watchLimits({ logins: failures(size, minute), open: concurrency(9) });
    const left = async () => (await watched.limits.inspect({ logins: me })).logins?.left;
    return { ...watched, left, limiter: honoLimiter(watched.limits, { failed }) };
  }

  it("count, and good ones don't", async () => {
    const { limiter, notices } = limitLogins();
    const app = new Hono();
    app.post("/login", limiter({ logins: byAddress }), async (c) => {
      const { password } = await c.req.json<{ password: string }>();
      return password === "right" ? c.text("welcome") : c.text("wrong", 401);
    });
    const listening = await Listening.start(app);
    const tries: number[] = [];
    for (const password of ["right", "wrong", "right", "wrong", "right", "wrong"])
      tries.push((await listening.ask("/login", login(password))).status);
    expect(tries).toEqual([200, 401, 200, 401, 429, 429]);
    expect(notices).toEqual([]);
  });

  it("count when they come at the same time too", async () => {
    const { limiter } = limitLogins();
    const work = new Work();
    const app = new Hono();
    app.post("/login", limiter({ logins: byAddress }), async (c) => {
      await work.run();
      return c.body(null, 401);
    });
    const listening = await Listening.start(app);
    const all = Array.from({ length: 6 }, () => listening.ask("/login", { method: "POST" }));
    await until(() => work.begun === 2);
    await settle();
    work.end();
    const statuses = (await Promise.all(all)).map(({ status }) => status);
    expect(statuses.sort()).toEqual([401, 401, 429, 429, 429, 429]);
    expect(work.begun).toBe(2);
  });

  it("count by what the route has answered, also when a middleware below another limiter makes a redirect of it", async () => {
    const { limiter } = limitLogins();
    const app = new Hono();
    app.use(limiter({ open: byAddress }));
    app.use(async (c, next) => {
      await next();
      if (c.res.status === 401) c.res = c.redirect("/login?error=1");
    });
    app.post("/login", limiter({ logins: byAddress }), (c) => c.text("wrong", 401));
    const listening = await Listening.start(app);
    expect(await listening.askTimes(3, "/login", login("wrong"))).toEqual([302, 302, 429]);
  });

  it("ask `failed` only about answers of the app, not about a refusal by another limit", async () => {
    const { limits } = watchLimits({ logins: failures(9, minute), all: rate(1, minute) });
    const asked: number[] = [];
    const limiter = honoLimiter(limits, { failed: (c) => asked.push(c.res.status) < 0 });
    const app = new Hono();
    app.use("/login", limiter({ logins: byAddress }));
    app.post("/login", limiter({ all: byAddress }), (c) => c.text("welcome"));
    const listening = await Listening.start(app);
    expect(await listening.askTimes(2, "/login", login("right"))).toEqual([200, 429]);
    expect(asked).toEqual([200]);
  });

  it("count by what the error handler of the app answers", async () => {
    const { limiter } = limitLogins();
    const app = new Hono();
    app.post("/login", limiter({ logins: byAddress }), () => {
      throw new Error("wrong password");
    });
    app.onError((error, c) => c.text(error.message, 401));
    const listening = await Listening.start(app);
    expect(await listening.askTimes(3, "/login", { method: "POST" })).toEqual([401, 401, 429]);
  });

  it.each<{ after: string; answer: Answering; status?: 400 | 500 }>([
    {
      after: "an error, and the app says 500",
      status: 500,
      answer: () => {
        throw new Error("The caller left");
      },
    },
    {
      after: "the reason of its signal, and the app says 400",
      status: 400,
      answer: (_c, reason) => {
        throw reason;
      },
    },
    {
      after: "a thrown word that is no error",
      answer: () => {
        throw "The caller left";
      },
    },
    { after: "the answer to a wrong password", answer: (c) => c.text("wrong", 401) },
    { after: "a refusal of another kind", answer: (c) => c.text("stopped", 503) },
  ])(
    "count for a caller who leaves before it is known, with $after",
    async ({ answer, status = 500 }) => {
      const { limiter, left, codes } = limitLogins();
      const work = new Work();
      const app = new Hono();
      app.use(limiter({ logins: byAddress }));
      app.post("/login", limiter({ logins: byAddress }), async (c) => {
        await work.run();
        return answer(c, limiter.held(c)?.signal?.reason);
      });
      app.onError((_error, c) => c.body(null, status));
      const listening = await Listening.start(app);
      const { leave } = listening.begin("/login", { method: "POST" });
      await until(() => work.begun === 1);
      leave();
      await until(() => listening.closed === 1);
      work.end();
      await settle();
      expect(await left()).toBe(1);
      expect(codes()).toEqual([]);
    },
  );

  it.each<{ how: string; answer: Answering }>([
    { how: "with a body", answer: (c) => c.text("welcome") },
    { how: "with 204", answer: (c) => c.body(null, 204) },
    { how: "with another page", answer: (c) => c.redirect("/home") },
  ])(
    "don't count for a caller who leaves, when the answer was a good one, $how",
    async ({ answer }) => {
      const { limiter, left } = limitLogins();
      const work = new Work();
      let answered = 0;
      const app = new Hono();
      app.post("/login", limiter({ logins: byAddress }), async (c) => {
        await work.run();
        answered += 1;
        return answer(c, undefined);
      });
      const listening = await Listening.start(app);
      const { leave } = listening.begin("/login", { method: "POST" });
      await until(() => work.begun === 1);
      leave();
      await until(() => listening.closed === 1);
      work.end();
      await until(() => answered === 1);
      await settle();
      expect(await left()).toBe(2);
    },
  );

  it.each([
    { where: "alone", hasSlowWork: false, asksForSignal: false },
    { where: "above a limit on slow work", hasSlowWork: true, asksForSignal: false },
    { where: "where the app asks for the signal", hasSlowWork: false, asksForSignal: true },
  ])(
    "are over with the status, while the rest of the answer is still on its way, $where",
    async ({ hasSlowWork, asksForSignal }) => {
      const { limiter, left } = limitLogins();
      const app = new Hono();
      const slow = () =>
        new ReadableStream({ start: (stream) => stream.enqueue(Buffer.from("a")) });
      app.use("/login", limiter({ logins: byAddress }));
      if (hasSlowWork) app.use("/login", limiter({ open: byAddress }));
      app.post("/login", (c) => {
        if (asksForSignal) limiter.held(c)?.signal.throwIfAborted();
        return c.body(slow(), 400);
      });
      const listening = await Listening.start(app);
      const { sent, leave } = listening.begin("/login", { method: "POST" });
      await once(sent, "response");
      await until(async () => (await left()) === 2);
      leave();
      await until(() => listening.closed === 1);
      await settle();
      expect(await left()).toBe(2);
    },
  );

  it.each(["*", "/api/*"])(
    "in front of all routes below %s count by their status alone, not for a page that nobody waited for",
    async (path) => {
      const { limiter, left } = limitLogins();
      const work = new Work();
      const app = new Hono();
      app.use(path, limiter({ logins: byAddress, open: byAddress }));
      app.get("/api/search", async () => {
        await work.run();
        throw new Error("The caller left");
      });
      app.post("/api/login", (c) => c.body(null, 401));
      app.onError((_error, c) => c.body(null, 500));
      const listening = await Listening.start(app);
      const { leave } = listening.begin("/api/search");
      await until(() => work.begun === 1);
      leave();
      await until(() => listening.closed === 1);
      work.end();
      await settle();
      expect(await left()).toBe(2);
      const post = { method: "POST" };
      expect(await listening.askTimes(3, "/api/login", post)).toEqual([401, 401, 429]);
    },
  );

  it("count for a caller who leaves where `use` names the path of the sign-in alone", async () => {
    const { limiter, left } = limitLogins();
    const work = new Work();
    const app = new Hono();
    app.use("/login", limiter({ logins: byAddress }));
    app.post("/login", async () => {
      await work.run();
      throw new Error("The caller left");
    });
    app.onError((_error, c) => c.body(null, 500));
    const listening = await Listening.start(app);
    const { leave } = listening.begin("/login", { method: "POST" });
    await until(() => work.begun === 1);
    leave();
    await until(() => listening.closed === 1);
    work.end();
    await until(async () => (await left()) === 1);
    await settle();
    expect(await left()).toBe(1);
  });

  it("don't count for what another limit has refused, or a body that can't be read", async () => {
    const { limits } = watchLimits({ logins: failures(2, minute), all: rate(2, minute) });
    const limiter = honoLimiter(limits, { failed: (c) => c.res.status >= 401 });
    const app = new Hono();
    app.post("/login", limiter({ logins: byAddress }), limiter({ all: byAddress }), async (c) => {
      const body = await c.req.json().catch(() => undefined);
      return body === undefined ? c.text("broken", 400) : c.text("welcome");
    });
    const listening = await Listening.start(app);
    const statuses = [
      await listening.ask("/login", { method: "POST", body: "{" }),
      await listening.ask("/login", login("right")),
      await listening.ask("/login", login("right")),
      await listening.ask("/login", login("right")),
    ].map(({ status }) => status);
    expect(statuses).toEqual([400, 200, 429, 429]);
    expect((await limits.inspect({ logins: me })).logins?.left).toBe(2);
  });

  it("say so when `failed` finds none in what a sign-in refuses", async () => {
    const { limits, notices } = watchLimits({ logins: failures(50, minute) });
    const limiter = honoLimiter(limits, { failed: (c) => c.res.status === 403 });
    const app = new Hono();
    app.post("/login", limiter({ logins: byAddress }), (c) => c.body(null, 401));
    const listening = await Listening.start(app);
    await listening.askTimes(30, "/login", { method: "POST" });
    expect(notices).toMatchObject([
      { route: "POST /login", message: expect.stringContaining("(c) => c.res.status === 401") },
    ]);
  });
});
