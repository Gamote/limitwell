import { once } from "node:events";
import type { ErrorRequestHandler, Request, RequestHandler, Response } from "express";
import { failures, rate } from "limitwell";
import { afterEach, expect, it, vi } from "vitest";
import { expressLimiter } from "../src/index.ts";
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

type Answering = (res: Response, next: (error: unknown) => void, reason: unknown) => unknown;

const failed = (_req: Request, res: Response) => res.statusCode === 401;
const login = (password: string) => ({ method: "POST", body: JSON.stringify({ password }) });

describeEachExpress("failed attempts with $version", ({ express }) => {
  function limitLogins(size = 2) {
    const watched = watchLimits({ logins: failures(size, minute) });
    const left = async () => (await watched.limits.inspect({ logins: me })).logins?.left;
    return { ...watched, left, limiter: expressLimiter(watched.limits, { failed }) };
  }

  it("count, and good ones don't", async () => {
    const { limiter, notices } = limitLogins();
    const app = express();
    app.post("/login", express.json(), limiter({ logins: byAddress }), (req, res) => {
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
    const { limiter } = limitLogins();
    const work = new Work();
    const app = express();
    app.post("/login", limiter({ logins: byAddress }), (_req, res) => {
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

  it.each<{ after: string; answer: Answering; onError?: ErrorRequestHandler }>([
    {
      after: "an error, and the app says 500",
      answer: (_res, next) => next(new Error("The caller left")),
      onError: (_error, _req, res, _next) => void res.status(500).end(),
    },
    {
      after: "the reason of its signal, and Express answers",
      answer: (_res, next, reason) => next(reason),
    },
    {
      after: "the reason of its signal, and the app says what is written on it",
      answer: (_res, next, reason) => next(reason),
      onError: (error, _req, res, _next) => void res.status(error.statusCode).end(),
    },
    {
      after: "an error, and the app says 400",
      answer: (_res, next) => next(new Error("The caller left")),
      onError: (_error, _req, res, _next) => void res.status(400).json({ message: "stopped" }),
    },
    { after: "an end without an answer", answer: (res) => res.end() },
    { after: "an end that only calls back", answer: (res) => res.end(() => {}) },
    { after: "no answer at all", answer: () => undefined },
  ])(
    "count for a caller who leaves before it is known, with $after",
    async ({ answer, onError }) => {
      stopTime();
      const { limiter, left, codes } = limitLogins();
      const work = new Work();
      const app = express();
      // Express writes an error that nobody handles into the log, except in a test.
      app.set("env", "test");
      app.post("/login", limiter({ logins: byAddress }), (req, res, next) => {
        const signal = limiter.held(req)?.signal;
        void work.run().then(() => answer(res, next, signal?.reason));
      });
      if (onError !== undefined) app.use(onError);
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
    },
  );

  it("count for a caller who leaves also where the limit stands in front of all routes and at the sign-in", async () => {
    const { limiter, left } = limitLogins();
    const work = new Work();
    const app = express();
    app.use(limiter({ logins: byAddress }));
    app.post("/login", limiter({ logins: byAddress }), (_req, _res, next) => {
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

  it.each<{ how: string; answer: Answering }>([
    { how: "with a body", answer: (res) => res.send("welcome") },
    { how: "with 204", answer: (res) => res.status(204).end() },
    { how: "with another page", answer: (res) => res.redirect("/home") },
  ])(
    "don't count for a caller who leaves, when the answer was a good one, $how",
    async ({ answer }) => {
      const { limiter, left } = limitLogins();
      const work = new Work();
      let answered = 0;
      const app = express();
      app.post("/login", limiter({ logins: byAddress }), (_req, res, next) => {
        void work.run().then(() => {
          answer(res, next, undefined);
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
    },
  );

  it("don't count when a caller leaves in the middle of an answer that was seen, whatever its status", async () => {
    const { limiter, left } = limitLogins();
    const app = express();
    app.post("/login", limiter({ logins: byAddress }), (_req, res) => {
      res.status(400).write("Send an email");
      res.once("close", () => res.end());
    });
    const listening = await Listening.start(app);
    const { sent, leave } = listening.begin("/login", { method: "POST" });
    await once(sent, "response");
    expect(await left()).toBe(1);
    leave();
    await until(async () => (await left()) === 2);
  });

  it.each<{ what: string; route: (work: Work) => RequestHandler }>([
    {
      what: "an error",
      route: (work) => (_req, _res, next) => {
        void work.run().then(() => next(new Error("The caller left")));
      },
    },
    { what: "no answer at all", route: (work) => () => void work.run() },
  ])(
    "in front of all routes count by their status alone, not for a page that nobody waited for, with $what",
    async ({ route }) => {
      stopTime();
      const { limiter, left } = limitLogins();
      const work = new Work();
      const app = express();
      app.use(limiter({ logins: byAddress }));
      app.get("/search", route(work));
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
      await settle();
      await vi.advanceTimersByTimeAsync(30_000);
      await until(async () => (await left()) === 2);
      expect(await listening.askTimes(3, "/login", { method: "POST" })).toEqual([401, 401, 429]);
    },
  );

  it("don't count for what another limit has refused, or a body that can't be read", async () => {
    const { limits } = watchLimits({ logins: failures(2, minute), all: rate(2, minute) });
    const limiter = expressLimiter(limits, { failed: (_req, res) => res.statusCode >= 401 });
    const app = express();
    app.post(
      "/login",
      limiter({ logins: byAddress }),
      express.json(),
      limiter({ all: byAddress }),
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
    const limiter = expressLimiter(limits, { failed: (_req, res) => res.statusCode === 403 });
    const app = express();
    app.post("/login", limiter({ logins: byAddress }), (_req, res) => res.status(401).end());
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
