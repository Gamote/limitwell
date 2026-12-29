import { readFileSync } from "node:fs";
import { ServerResponse } from "node:http";
import { connect } from "node:net";
import { PassThrough, pipeline, Readable } from "node:stream";
import type { Request, Response } from "express";
import { concurrency, failures, rate } from "limitwell";
import { afterEach, expect, it, vi } from "vitest";
import { expressLimiter } from "../src/index.ts";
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
  Work,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.useRealTimers();
});

type Route = (
  held: { readonly signal?: AbortSignal | undefined } | undefined,
  res: Response,
  next: (error?: unknown) => void,
) => unknown;

/** As Express asks for it: once an answer has begun, only Express itself can break it off. */
const answerError = (
  error: Error,
  _req: Request,
  res: Response,
  next: (error: unknown) => void,
) => {
  if (res.headersSent) next(error);
  else res.status(500).send(error.message);
};

describeEachExpress("open work with $version", ({ express }) => {
  function limitOpen(size = 1) {
    const watched = watchLimits({ open: concurrency(size) });
    const left = async () => (await watched.limits.inspect({ open: me })).open?.left;
    return { ...watched, left, limiter: expressLimiter(watched.limits) };
  }

  it.each<{ way: string; answer: (res: Response, next: (error?: unknown) => void) => unknown }>([
    { way: "at once", answer: (res) => res.send("done") },
    { way: "by a callback", answer: (res) => setImmediate(() => res.json({ done: true })) },
    { way: "without a body", answer: (res) => res.status(204).end() },
    { way: "in pieces", answer: (res) => [res.write("a"), setImmediate(() => res.end("b"))] },
    { way: "with an error", answer: (_res, next) => next(new Error("broken")) },
    {
      way: "with an error behind a part of it",
      answer: (res, next) => [res.write("a"), next("x")],
    },
    { way: "in the next handler", answer: (_res, next) => next() },
    { way: "in the next route", answer: (_res, next) => next("route") },
    { way: "through a stream", answer: (res) => Readable.from(["a", "b"]).pipe(res) },
    { way: "through a pipeline", answer: (res) => pipeline(Readable.from(["a"]), res, () => {}) },
  ])("has its place until the answer is out, when the route answers $way", async (it) => {
    const { limiter, left, codes } = limitOpen();
    const work = new Work();
    const app = express();
    app.get(
      "/",
      limiter({ open: byAddress }),
      (_req, res, next) => {
        void work.run().then(() => it.answer(res, next));
      },
      ok,
    );
    app.get("/", ok);
    app.use(answerError);
    const listening = await Listening.start(app);
    const first = listening.begin("/");
    await until(() => work.begun === 1);
    expect(await left()).toBe(0);
    expect((await listening.ask("/")).status).toBe(429);
    work.end();
    await first.answer.catch(() => undefined);
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("has its place while a file is sent", async () => {
    const { limiter, left, codes } = limitOpen();
    const file = import.meta.filename;
    const app = express();
    app.get("/", limiter({ open: byAddress }), (_req, res) => res.sendFile(file));
    const listening = await Listening.start(app);
    expect((await listening.ask("/")).body).toBe(readFileSync(file, "utf8"));
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("of a WebSocket ends with its connection, and is no failed attempt", async () => {
    const { limits, codes } = watchLimits({ open: concurrency(1), logins: failures(1, minute) });
    const limiter = expressLimiter(limits, { failed: (_req, res) => res.statusCode === 401 });
    let opened = 0;
    const app = express();
    app.use(limiter({ open: byAddress, logins: byAddress }));
    app.get("/chat", limiter({ logins: byAddress }), () => {
      opened += 1;
    });
    const { server } = await Listening.start(app);
    // As `express-ws` does it: the request goes through the app with an answer that leads nowhere.
    server.on("upgrade", (req, socket) => {
      socket.on("end", () => socket.end()).resume();
      app(req as Request, new ServerResponse(req) as Response);
    });
    const left = async () => {
      const { open, logins } = await limits.inspect({ open: me, logins: me });
      return [open?.left, logins?.left];
    };
    for (let round = 1; round <= 3; round += 1) {
      const socket = connect((server.address() as { port: number }).port, "127.0.0.1");
      socket.write(
        "GET /chat HTTP/1.1\r\nhost: a\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n",
      );
      await until(() => opened === round);
      expect(await left()).toEqual([0, 0]);
      socket.destroy();
      await until(async () => (await left()).every((one) => one === 1));
    }
    expect(codes()).toEqual([]);
  });

  it("holds one place for its app and its route together", async () => {
    const { limiter, left } = limitOpen();
    const app = express();
    app.use(limiter({ open: byAddress }));
    app.get("/", limiter({ open: byAddress }), limiter({ open: byAddress }), ok);
    const listening = await Listening.start(app);
    expect(await listening.askTimes(2, "/")).toEqual([200, 200]);
    await until(async () => (await left()) === 1);
  });

  it("stops by its signal when the caller leaves, and keeps the place until it has ended", async () => {
    const { limiter, left, codes } = limitOpen();
    let reason: unknown;
    const stopped = new Work();
    const app = express();
    app.get("/", limiter({ open: byAddress }), (req, _res, next) => {
      const signal = limiter.held(req)?.signal as AbortSignal;
      signal.addEventListener("abort", () => {
        reason = signal.reason;
        void stopped.run().then(() => next(reason));
      });
    });
    app.use(answerError);
    const listening = await Listening.start(app);
    const { leave } = listening.begin("/");
    await until(async () => (await left()) === 0);
    leave();
    await until(() => stopped.begun === 1);
    expect(reason).toMatchObject({ message: "The caller left" });
    await settle();
    expect(await left()).toBe(0);
    stopped.end();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("goes on without its caller where the route says so, also below a limit for all routes", async () => {
    const { limits, codes } = watchLimits({ all: rate(9, minute), open: concurrency(1) });
    const limiter = expressLimiter(limits);
    const work = new Work();
    let signal: AbortSignal | undefined;
    const app = express();
    app.use(limiter({ all: byAddress }));
    const webhook = limiter({ open: byAddress }, { runWhenCallerLeft: true });
    app.post("/webhook", webhook, (req, res) => {
      signal = limiter.held(req)?.signal;
      void work.run().then(() => res.send("done"));
    });
    const listening = await Listening.start(app);
    let isGone = false;
    listening.server.on("connection", (socket) => socket.once("close", () => (isGone = true)));
    const { leave } = listening.begin("/webhook", { method: "POST" });
    await until(() => work.begun === 1);
    leave();
    await until(() => isGone);
    await settle();
    expect(signal?.aborted).toBe(false);
    expect((await limits.inspect({ open: me })).open?.left).toBe(0);
    work.end();
    await until(async () => (await limits.inspect({ open: me })).open?.left === 1);
    expect(codes()).toEqual([]);
  });

  it.each<{ what: string; send: Route }>([
    {
      what: "an export that stops at its signal, and ends its answer for nobody",
      send: async (held, res, next) => {
        try {
          await new Promise((_, stop) => {
            held?.signal?.addEventListener("abort", () => stop(held.signal?.reason));
          });
        } catch (error) {
          if (res.destroyed) res.end();
          else next(error);
        }
      },
    },
    {
      what: "a download through `pipeline`",
      send: (_held, res) => {
        async function* readRows() {
          while (true) yield "a row\n";
        }
        pipeline(Readable.from(readRows()), res, () => {});
      },
    },
  ])("gives its place back at once when its caller leaves: $what", async ({ send }) => {
    const { limiter, left, codes } = limitOpen();
    const errors: unknown[] = [];
    const app = express();
    app.get("/", limiter({ open: byAddress }), (req, res, next) => {
      void send(limiter.held(req), res, next);
    });
    app.use((error: unknown, _req: Request, res: Response, _next: unknown) => {
      errors.push(error);
      res.end();
    });
    const listening = await Listening.start(app);
    const { leave } = listening.begin("/");
    await until(async () => (await left()) === 0);
    await settle();
    leave();
    await until(async () => (await left()) === 1);
    expect(errors).toEqual([]);
    expect(codes()).toEqual([]);
  });

  it("gives its place back 30 seconds after its caller has left, when nobody answers", async () => {
    stopTime();
    const { limiter, left, notices } = limitOpen();
    const app = express();
    app.get("/job/:id", limiter({ open: byAddress }), () => undefined);
    const listening = await Listening.start(app);
    const { leave } = listening.begin("/job/7");
    await until(async () => (await left()) === 0);
    leave();
    await settle();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(await left()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await until(async () => (await left()) === 1);
    expect(notices).toMatchObject([
      {
        code: "WORK_END_NOT_SEEN",
        route: "GET /job/:id",
        message: expect.stringContaining("res.end()"),
      },
    ]);
  });

  it("knows a stream that stays open behind `pipe` when its caller has left", async () => {
    stopTime();
    const { limiter, left, notices } = limitOpen();
    const source = new PassThrough();
    const app = express();
    app.get("/", limiter({ open: byAddress }), (_req, res) => {
      source.pipe(res);
      source.write("a");
    });
    const listening = await Listening.start(app);
    const { leave } = listening.begin("/");
    await until(async () => (await left()) === 0);
    await settle();
    leave();
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    await until(async () => (await left()) === 1);
    expect(notices).toMatchObject([
      { code: "WORK_END_NOT_SEEN", message: expect.stringContaining("`pipeline` of node:stream") },
    ]);
  });

  it("waits for room, and never runs for a caller who has left meanwhile", async () => {
    const { limits, codes } = watchLimits({
      open: concurrency(1, { overLimit: { waitUpTo: minute } }),
    });
    const limiter = expressLimiter(limits);
    const work = new Work();
    const errors: unknown[] = [];
    let [arrived, left] = [0, 0];
    const app = express();
    app.use((req, _res, next) => {
      arrived += 1;
      req.socket.once("close", () => {
        left += 1;
      });
      next();
    });
    app.get("/", limiter({ open: byAddress }), (_req, res) => {
      void work.run().then(() => res.send("done"));
    });
    app.get("/webhook", limiter({ open: byAddress }, { runWhenCallerLeft: true }), (_req, res) => {
      void work.run().then(() => res.send("done"));
    });
    app.use((error: unknown, _req: Request, res: Response, _next: unknown) => {
      errors.push(error);
      res.end();
    });
    const listening = await Listening.start(app);
    const first = listening.begin("/");
    await until(() => work.begun === 1);
    const others = [listening.begin("/"), listening.begin("/webhook")];
    await until(() => arrived === 3);
    await settle();
    for (const { leave } of others) leave();
    await until(() => left === 2);
    work.end();
    expect((await first.answer).body).toBe("done");
    // Only the webhook.
    await until(() => work.begun === 2);
    work.end();
    await until(async () => (await limits.inspect({ open: me })).open?.left === 1);
    expect(work.begun).toBe(2);
    expect(errors).toEqual([]);
    expect(codes()).toEqual([]);
  });

  it("refuses whoever waits when the limits close, and runs nothing for them", async () => {
    const { limits } = watchLimits({ open: concurrency(1, { overLimit: { waitUpTo: minute } }) });
    const limiter = expressLimiter(limits);
    const work = new Work();
    let [arrived, left] = [0, 0];
    const app = express();
    app.use((req, _res, next) => {
      arrived += 1;
      req.socket.once("close", () => {
        left += 1;
      });
      next();
    });
    for (const [path, runWhenCallerLeft] of [
      ["/", false],
      ["/webhook", true],
    ] as const)
      app.get(path, limiter({ open: byAddress }, { runWhenCallerLeft }), (_req, res) => {
        void work.run().then(() => res.send("done"));
      });
    const listening = await Listening.start(app);
    const first = listening.begin("/");
    await until(() => work.begun === 1);
    const [second, webhook] = [listening.begin("/"), listening.begin("/webhook")];
    await until(() => arrived === 3);
    await settle();
    webhook.leave();
    await until(() => left === 1);
    const closed = limits.close({ within: { seconds: 5 } });
    const { status, body } = await second.answer;
    expect([status, JSON.parse(body).reason]).toEqual([503, "CLOSING"]);
    await settle();
    expect(work.begun).toBe(1);
    work.end();
    expect((await first.answer).status).toBe(200);
    await closed;
  });

  it("tells a route all that its request holds", async () => {
    const { limits } = watchLimits({
      open: concurrency(3),
      all: rate(9, minute),
      other: concurrency(2),
    });
    const limiter = expressLimiter(limits);
    const app = express();
    app.get("/nothing", (req, res) => res.json({ held: limiter.held(req) ?? null }));
    app.use(limiter({ all: byAddress, open: byAddress }));
    app.get("/", limiter({ other: byAddress }), (req, res) => {
      const held = limiter.held(req);
      const lefts = Object.entries(held?.limits ?? {}).map(([name, limit]) => [name, limit?.left]);
      res.json({ lefts, keys: Object.keys(held ?? {}), aborted: held?.signal?.aborted });
    });
    const listening = await Listening.start(app);
    expect(JSON.parse((await listening.ask("/nothing")).body)).toEqual({ held: null });
    expect(JSON.parse((await listening.ask("/")).body)).toEqual({
      lefts: [
        ["all", 8],
        ["open", 2],
        ["other", 1],
      ],
      keys: ["ok", "limits", "signal", "setCost"],
      aborted: false,
    });
  });

  it("tells nothing of what other limits hold", async () => {
    const [{ limits: one }, { limits: other }] = [
      watchLimits({ open: concurrency(3) }),
      watchLimits({ others: concurrency(3) }),
    ];
    const [limiter, otherLimiter] = [expressLimiter(one), expressLimiter(other)];
    const app = express();
    app.use(limiter({ open: byAddress }), otherLimiter({ others: byAddress }));
    app.get("/", (req, res) => {
      const all = [limiter.held(req), otherLimiter.held(req)];
      res.json(all.map((held) => Object.keys(held?.limits ?? {})));
    });
    const listening = await Listening.start(app);
    expect((await listening.ask("/")).body).toBe('[["open"],["others"]]');
  });

  it("leaves no listeners at a connection that is used again and again", async () => {
    const { limiter } = limitOpen(3);
    const counts = new Set<number>();
    const app = express();
    app.use((req, _res, next) => {
      counts.add(req.socket.listenerCount("close"));
      next();
    });
    app.get("/", limiter({ open: byAddress }), ok);
    const listening = await Listening.start(app);
    await listening.askTimes(15, "/");
    expect(counts.size).toBe(1);
  });

  it("ends for a request that somebody answers above the limits' own answer", async () => {
    const { limiter, left } = limitOpen();
    const app = express();
    app.use((_req, res, next) => {
      res.send("too late");
      next();
    });
    app.get("/", limiter({ open: byAddress }), () => {
      throw new Error("must not run");
    });
    const listening = await Listening.start(app);
    expect((await listening.ask("/")).body).toBe("too late");
    await settle();
    expect(await left()).toBe(1);
  });
});
