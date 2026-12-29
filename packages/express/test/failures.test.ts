import type { Request, Response } from "express";
import { failures, rate } from "limitwell";
import { afterEach, expect, it, vi } from "vitest";
import { expressLimits } from "../src/index.ts";
import {
  byAddress,
  describeEachExpress,
  Listening,
  me,
  minute,
  settle,
  stopTime,
  until,
  Work,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.useRealTimers();
});

const failed = (_req: Request, res: Response) => res.statusCode === 401;
const login = (password: string) => ({ method: "POST", body: JSON.stringify({ password }) });

describeEachExpress("failed attempts with $version", ({ express }) => {
  function limitLogins(size = 2) {
    const watched = watchLimits({ logins: failures(size, minute) });
    const left = async () => (await watched.limits.inspect({ logins: me })).logins?.left;
    return { ...watched, left, protect: expressLimits(watched.limits, { failed }) };
  }

  it("count, and good ones don't", async () => {
    const { protect, notices } = limitLogins();
    const app = express();
    app.post("/login", express.json(), protect({ logins: byAddress }), (req, res) => {
      if (req.body.password === "right") res.send("welcome");
      else res.status(401).send("wrong");
    });
    const listening = await Listening.start(app);
    const tries: number[] = [];
    for (const password of ["right", "wrong", "right", "wrong", "right", "wrong"])
      tries.push((await listening.ask("/login", login(password))).status);
    expect(tries).toEqual([200, 401, 200, 401, 429, 429]);
    expect(notices).toEqual([]);
  });

  it("count when they come at the same time too", async () => {
    const { protect } = limitLogins();
    const work = new Work();
    const app = express();
    app.post("/login", protect({ logins: byAddress }), (_req, res) => {
      void work.run().then(() => res.status(401).end());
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

  it.each<{ after: string; answer: (res: Response, next: (error: unknown) => void) => unknown }>([
    { after: "an error", answer: (_res, next) => next(new Error("The caller left")) },
    { after: "no answer at all", answer: () => undefined },
  ])("count for a caller who leaves before it is known, with $after", async ({ answer }) => {
    stopTime();
    const { protect, left, codes } = limitLogins();
    const work = new Work();
    const app = express();
    app.post("/login", protect({ logins: byAddress }), (_req, res, next) => {
      void work.run().then(() => answer(res, next));
    });
    app.use((_error: Error, _req: Request, res: Response, _next: unknown) => {
      res.status(500).end();
    });
    const listening = await Listening.start(app);
    let isGone = false;
    listening.server.on("connection", (socket) => socket.once("close", () => (isGone = true)));
    const { leave } = listening.begin("/login", { method: "POST" });
    await until(() => work.begun === 1);
    leave();
    await until(() => isGone);
    work.end();
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(await left()).toBe(1);
    expect(codes()).toEqual(answer.length === 0 ? ["WORK_END_NOT_SEEN"] : []);
  });

  it("count for a caller who leaves also where the limit stands in front of all routes and at the sign-in", async () => {
    const { protect, left } = limitLogins();
    const work = new Work();
    const app = express();
    app.use(protect({ logins: byAddress }));
    app.post("/login", protect({ logins: byAddress }), (_req, _res, next) => {
      void work.run().then(() => next(new Error("The caller left")));
    });
    app.use((_error: Error, _req: Request, res: Response, _next: unknown) => {
      res.status(500).end();
    });
    const listening = await Listening.start(app);
    let isGone = false;
    listening.server.on("connection", (socket) => socket.once("close", () => (isGone = true)));
    const { leave } = listening.begin("/login", { method: "POST" });
    await until(() => work.begun === 1);
    leave();
    await until(() => isGone);
    work.end();
    await settle();
    expect(await left()).toBe(1);
  });

  it("don't count for a caller who leaves, when the answer was a good one", async () => {
    const { protect, left } = limitLogins();
    const work = new Work();
    let answered = 0;
    const app = express();
    app.post("/login", protect({ logins: byAddress }), (_req, res) => {
      void work.run().then(() => {
        res.send("welcome");
        answered += 1;
      });
    });
    const listening = await Listening.start(app);
    let isGone = false;
    listening.server.on("connection", (socket) => socket.once("close", () => (isGone = true)));
    const { leave } = listening.begin("/login", { method: "POST" });
    await until(() => work.begun === 1);
    leave();
    await until(() => isGone);
    work.end();
    await until(() => answered === 1);
    await settle();
    expect(await left()).toBe(2);
  });

  it("in front of all routes count by their status alone, not for a page that nobody waited for", async () => {
    const { protect, left } = limitLogins();
    const work = new Work();
    const app = express();
    app.use(protect({ logins: byAddress }));
    app.get("/search", (_req, _res, next) => {
      void work.run().then(() => next(new Error("The caller left")));
    });
    app.post("/login", (_req, res) => res.status(401).end());
    app.use((_error: Error, _req: Request, res: Response, _next: unknown) => {
      res.status(500).end();
    });
    const listening = await Listening.start(app);
    let isGone = false;
    listening.server.on("connection", (socket) => socket.once("close", () => (isGone = true)));
    const { leave } = listening.begin("/search");
    await until(() => work.begun === 1);
    leave();
    await until(() => isGone);
    work.end();
    await until(async () => (await left()) === 2);
    expect(await listening.askTimes(3, "/login", { method: "POST" })).toEqual([401, 401, 429]);
  });

  it("don't count for what another limit has refused, or a body that can't be read", async () => {
    const { limits } = watchLimits({ logins: failures(2, minute), all: rate(2, minute) });
    const protect = expressLimits(limits, { failed: (_req, res) => res.statusCode >= 401 });
    const app = express();
    app.post(
      "/login",
      protect({ logins: byAddress }),
      express.json(),
      protect({ all: byAddress }),
      (_req, res) => res.send("welcome"),
    );
    const listening = await Listening.start(app);
    const statuses = [
      await listening.ask("/login", { method: "POST", body: "{" }),
      await listening.ask("/login", login("right")),
      await listening.ask("/login", login("right")),
      await listening.ask("/login", login("right")),
    ].map(({ status }) => status);
    expect(statuses).toEqual([400, 200, 200, 429]);
    expect((await limits.inspect({ logins: me })).logins?.left).toBe(2);
  });

  it("say so when `failed` finds none in what a sign-in refuses", async () => {
    const { limits, notices } = watchLimits({ logins: failures(50, minute) });
    const protect = expressLimits(limits, { failed: (_req, res) => res.statusCode === 403 });
    const app = express();
    app.post("/login", protect({ logins: byAddress }), (_req, res) => res.status(401).end());
    const listening = await Listening.start(app);
    await listening.askTimes(30, "/login", { method: "POST" });
    expect(notices).toMatchObject([
      {
        route: "POST /login",
        message: expect.stringContaining("(req, res) => res.statusCode === 401"),
      },
    ]);
  });
});
