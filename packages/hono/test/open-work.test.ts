import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import type { HttpBindings } from "@hono/node-server";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import type { Context, Next } from "hono";
import { streamSSE, streamText } from "hono/streaming";
import { concurrency, rate } from "limitwell";
import { afterEach, expect, it, vi } from "vitest";
import { honoLimiter } from "../src/index.ts";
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
  Work,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.useRealTimers();
});

type NodeContext = Context<{ Bindings: HttpBindings }>;
type Send = (c: NodeContext, work: Work, signal: AbortSignal) => Response | Promise<Response>;

const UPGRADE = { connection: "upgrade", upgrade: "websocket" };
const bytes = (text: string) => new TextEncoder().encode(text);

/** One piece at once, and the last one when the work has ended. */
function twoPieces(work: Work): ReadableStream {
  let sent = 0;
  return new ReadableStream({
    async pull(stream) {
      sent += 1;
      if (sent === 1) {
        stream.enqueue(bytes("a"));
        return;
      }
      await work.run();
      stream.enqueue(bytes("b"));
      stream.close();
    },
  });
}

/** Whoever leaves ends it, as a query that a database can stop. */
const untilAborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });

describeEachHono("open work with $version", ({ Hono }) => {
  function limitOpen(size = 1) {
    const watched = watchLimits({ open: concurrency(size) });
    const left = async () => (await watched.limits.inspect({ open: me })).open?.left;
    return { ...watched, left, limiter: honoLimiter(watched.limits) };
  }

  it.each<{ way: string; answer: (c: Context, next: Next) => unknown }>([
    { way: "with a text", answer: (c) => c.text("done") },
    { way: "without a body", answer: (c) => c.body(null, 204) },
    { way: "with a `Response` of its own", answer: () => new Response("done") },
    { way: "with bytes", answer: (c) => c.body(bytes("done")) },
    { way: "with another page", answer: (c) => c.redirect("/home") },
    {
      way: "with an error",
      answer: () => {
        throw new Error("broken");
      },
    },
    {
      way: "with a thrown word that is no error",
      answer: () => {
        throw "broken";
      },
    },
    { way: "in the next handler", answer: (_c, next) => next() },
    { way: "with nothing, which leads nowhere", answer: () => undefined },
  ])("has its place until the answer is there, when the route answers $way", async ({ answer }) => {
    const { limiter, left, codes } = limitOpen();
    const work = new Work();
    const app = new Hono();
    app.get(
      "/",
      limiter({ open: byAddress }),
      async (c, next) => {
        await work.run();
        return (await answer(c, next)) as Response;
      },
      ok,
    );
    app.onError((error, c) => c.text(error.message, 500));
    const listening = await Listening.start(app);
    const first = listening.begin("/");
    await until(() => work.begun === 1);
    expect(await left()).toBe(0);
    expect((await listening.ask("/")).status).toBe(429);
    work.end();
    await first.answer;
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("gives its place back after an answer that nobody can send any more", async () => {
    const { limits } = watchLimits({ open: concurrency(1), perVisitor: rate(9, minute) });
    const app = new Hono();
    const who = { open: () => "ada", perVisitor: () => "ada" };
    app.get("/", honoLimiter(limits, { headers: true })(who), async () => {
      const read = await fetch("data:,used");
      await read.text();
      return read;
    });
    expect((await app.request("/")).bodyUsed).toBe(true);
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(1);
  });

  it.each<{ way: string; send: Send; body: string }>([
    { way: "a web stream", send: (c, work) => c.body(twoPieces(work)), body: "ab" },
    {
      way: "a `Response` with a web stream",
      send: (_c, work) => new Response(twoPieces(work)),
      body: "ab",
    },
    {
      way: "`streamText`",
      send: (c, work) =>
        streamText(c, async (stream) => {
          await stream.write("a");
          await work.run();
          await stream.write("b");
        }),
      body: "ab",
    },
    {
      way: "`streamSSE`",
      send: (c, work) =>
        streamSSE(c, async (stream) => {
          await stream.writeSSE({ data: "a" });
          await work.run();
          await stream.writeSSE({ data: "b" });
        }),
      body: "data: a\n\ndata: b\n\n",
    },
    {
      way: "a stream of Node",
      send: (c, work) => {
        async function* rows() {
          yield bytes("a");
          await work.run();
          yield bytes("b");
        }
        return c.body(Readable.toWeb(Readable.from(rows())) as ReadableStream);
      },
      body: "ab",
    },
    {
      way: "the response of Node, which the route writes by itself",
      send: (c, work) => {
        const { outgoing } = c.env;
        outgoing.writeHead(200).write("a");
        void work.run().then(() => outgoing.end("b"));
        return RESPONSE_ALREADY_SENT;
      },
      body: "ab",
    },
  ])("has its place until the last piece is out, sent as $way", async ({ send, body }) => {
    const { limiter, left, codes } = limitOpen();
    const work = new Work();
    const app = new Hono<{ Bindings: HttpBindings }>();
    app.get("/", limiter({ open: byAddress }), (c) => send(c, work, c.req.raw.signal));
    const listening = await Listening.start(app);
    const first = listening.begin("/");
    await until(() => work.begun === 1);
    await settle();
    expect(await left()).toBe(0);
    expect((await listening.ask("/")).status).toBe(429);
    work.end();
    expect((await first.answer).body).toBe(body);
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("sends a large file as it is", async () => {
    const { limiter, left, codes } = limitOpen();
    const file = readFileSync(process.execPath).subarray(0, 5_000_000);
    const app = new Hono();
    const send = () => new Response(new Blob([file]).stream(), { headers: { "x-is": "a file" } });
    app.get("/", limiter({ open: byAddress }), send);
    const { port } = await Listening.start(app);
    const answer = await fetch(`http://127.0.0.1:${port}/`);
    expect(answer.headers.get("x-is")).toBe("a file");
    expect(file.equals(new Uint8Array(await answer.arrayBuffer()))).toBe(true);
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("holds one place for its app and its route together", async () => {
    const { limiter, left } = limitOpen();
    const app = new Hono();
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
    const app = new Hono();
    app.get("/", limiter({ open: byAddress }), async (c) => {
      const signal = limiter.held(c)?.signal as AbortSignal;
      await untilAborted(signal);
      reason = signal.reason;
      await stopped.run();
      throw reason;
    });
    app.onError((_error, c) => c.body(null, 500));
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
    const limiter = honoLimiter(limits);
    const work = new Work();
    let signal: AbortSignal | undefined;
    const app = new Hono();
    app.use(limiter({ all: byAddress }));
    const webhook = limiter({ open: byAddress }, { runWhenCallerLeft: true });
    app.post("/webhook", webhook, async (c) => {
      signal = limiter.held(c)?.signal;
      await work.run();
      return c.text("done");
    });
    const listening = await Listening.start(app);
    const { leave } = listening.begin("/webhook", { method: "POST" });
    await until(() => work.begun === 1);
    leave();
    await until(() => listening.closed === 1);
    await settle();
    expect(signal?.aborted).toBe(false);
    expect((await limits.inspect({ open: me })).open?.left).toBe(0);
    work.end();
    await until(async () => (await limits.inspect({ open: me })).open?.left === 1);
    expect(codes()).toEqual([]);
  });

  it.each<{ what: string; send: Send }>([
    {
      what: "a web stream that closes at the signal",
      send: (c, _work, signal) =>
        c.body(
          new ReadableStream({
            start: async (stream) => {
              stream.enqueue(bytes("a"));
              await untilAborted(signal);
              stream.close();
            },
          }),
        ),
    },
    {
      what: "the answer of another server, asked with the signal",
      send: async (_c, _work, signal) => {
        const endless = new Hono().get("/", (c) =>
          streamText(c, async (stream) => {
            await stream.write("a");
            await untilAborted(c.req.raw.signal);
          }),
        );
        const { port } = await Listening.start(endless);
        return fetch(`http://127.0.0.1:${port}/`, { signal });
      },
    },
    {
      what: "`streamText` that looks at the signal",
      send: (c, _work, signal) =>
        streamText(c, async (stream) => {
          await stream.write("a");
          await untilAborted(signal);
        }),
    },
    {
      what: "`streamSSE` that looks at the signal",
      send: (c, _work, signal) =>
        streamSSE(c, async (stream) => {
          while (!signal.aborted) {
            await stream.writeSSE({ data: "a" });
            await stream.sleep(1);
          }
        }),
    },
  ])("gives its place back at once when its caller leaves: $what", async ({ send }) => {
    const { limiter, left, codes } = limitOpen();
    const app = new Hono<{ Bindings: HttpBindings }>();
    app.get("/", limiter({ open: byAddress }), (c) =>
      send(c, new Work(), limiter.held(c)?.signal as AbortSignal),
    );
    const listening = await Listening.start(app);
    const { sent, leave } = listening.begin("/");
    await new Promise((resolve) => sent.once("response", resolve));
    expect(await left()).toBe(0);
    leave();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  let isOver = false;
  it.each<{ how: string; send: (c: NodeContext) => Response }>([
    {
      how: "writing with `streamText`",
      send: (c) =>
        streamText(c, async (stream) => {
          while (!isOver) {
            await stream.write("a");
            await new Promise((resolve) => setImmediate(resolve));
          }
        }),
    },
    {
      how: "with the response of Node",
      send: (c) => {
        c.env.outgoing.writeHead(200).write("a");
        return RESPONSE_ALREADY_SENT;
      },
    },
  ])(
    "gives its place back 30 seconds after its caller has left, when it goes on $how",
    async ({ send }) => {
      isOver = false;
      const { limiter, left, notices } = limitOpen();
      const app = new Hono<{ Bindings: HttpBindings }>();
      app.get("/job/:id", limiter({ open: byAddress }), send);
      const listening = await Listening.start(app);
      const { sent, leave } = listening.begin("/job/7");
      await new Promise((resolve) => sent.once("response", resolve));
      stopTime();
      leave();
      await until(() => listening.closed === 1);
      await settle();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(await left()).toBe(0);
      await vi.advanceTimersByTimeAsync(1_100);
      await until(async () => (await left()) === 1);
      isOver = true;
      expect(notices).toMatchObject([
        {
          code: "WORK_END_NOT_SEEN",
          route: "GET /job/:id",
          message: expect.stringContaining("limiter.held(c)?.signal"),
        },
      ]);
    },
  );

  it.each([
    { where: "above it", isBetween: false, status: 504, headers: {} },
    { where: "between it and another limiter", isBetween: true, status: 504, headers: {} },
    {
      where: "above it, to somebody who asks for a WebSocket,",
      isBetween: false,
      status: 200,
      headers: UPGRADE,
    },
  ])(
    "keeps its place while it goes on after a middleware $where has answered, and no longer",
    async ({ isBetween, status, headers }) => {
      const { limiter, left, codes } = limitOpen();
      const work = new Work();
      const errors: unknown[] = [];
      const tooLate = new Error("too late");
      const app = new Hono();
      // As Hono does it for a `timeout()`.
      app.onError((error) => {
        if (error !== tooLate) errors.push(error);
        const { body } = new Response("too late");
        return new Response(body, { status });
      });
      if (isBetween)
        app.use(honoLimiter(watchLimits({ all: rate(9, minute) }).limits)({ all: byAddress }));
      app.use(async (_c, next) => {
        void next();
        await until(() => work.begun === 1);
        throw tooLate;
      });
      app.get("/", limiter({ open: byAddress }), async (c) => {
        await work.run();
        return c.text("done");
      });
      const listening = await Listening.start(app);
      expect((await listening.ask("/", { headers })).status).toBe(status);
      expect(await left()).toBe(0);
      work.end();
      await until(async () => (await left()) === 1);
      expect([errors, codes()]).toEqual([[], []]);
    },
  );

  it("stops at once for a `HEAD`, whose answer has no body", async () => {
    const { limiter, left, codes } = limitOpen();
    const app = new Hono();
    app.get("/", limiter({ open: byAddress }), (c) => {
      const signal = limiter.held(c)?.signal as AbortSignal;
      return streamText(c, async (stream) => {
        await stream.write("a");
        await untilAborted(signal);
      });
    });
    const listening = await Listening.start(app);
    expect(await listening.ask("/", { method: "HEAD" })).toMatchObject({ status: 200, body: "" });
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("is told that its caller has left also where only a rate limits it", async () => {
    const { limits } = watchLimits({ perCaller: rate(9, minute) });
    const limiter = honoLimiter(limits);
    let hasStopped = false;
    const app = new Hono();
    app.get("/", limiter({ perCaller: byAddress }), (c) => {
      const signal = limiter.held(c)?.signal as AbortSignal;
      return streamText(c, async (stream) => {
        await stream.write("a");
        await untilAborted(signal);
        hasStopped = true;
      });
    });
    const listening = await Listening.start(app);
    const { sent, leave } = listening.begin("/");
    await new Promise((resolve) => sent.once("response", resolve));
    leave();
    await until(() => hasStopped);
  });

  it("gives its place back at once when the answer breaks off by itself", async () => {
    const { limiter, left, codes } = limitOpen();
    const app = new Hono();
    app.get("/", limiter({ open: byAddress }), (c) => {
      let sent = 0;
      const pull = (stream: ReadableStreamDefaultController) => {
        sent += 1;
        if (sent < 3) stream.enqueue(bytes("a"));
        else stream.error(new Error("the disk is gone"));
      };
      return c.body(new ReadableStream({ pull }));
    });
    const listening = await Listening.start(app);
    const { answer } = listening.begin("/");
    await expect(answer).rejects.toThrow();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("waits for room, and never runs for a caller who has left meanwhile", async () => {
    const { limits, codes } = watchLimits({
      open: concurrency(1, { overLimit: { waitUpTo: minute } }),
    });
    const limiter = honoLimiter(limits);
    const work = new Work();
    const errors: unknown[] = [];
    const statuses: number[] = [];
    let arrived = 0;
    const app = new Hono();
    app.use(async (c, next) => {
      arrived += 1;
      await next();
      statuses.push(c.res.status);
    });
    const run = async (c: Context) => {
      await work.run();
      return c.text("done");
    };
    app.get("/", limiter({ open: byAddress }), run);
    app.get("/webhook", limiter({ open: byAddress }, { runWhenCallerLeft: true }), run);
    app.onError((error, c) => {
      errors.push(error);
      return c.body(null, 500);
    });
    const listening = await Listening.start(app);
    const first = listening.begin("/");
    await until(() => work.begun === 1);
    const others = [listening.begin("/"), listening.begin("/webhook")];
    await until(() => arrived === 3);
    await settle();
    for (const { leave } of others) leave();
    await until(() => listening.closed === 2);
    work.end();
    expect((await first.answer).body).toBe("done");
    // Only the webhook.
    await until(() => work.begun === 2);
    work.end();
    await until(async () => (await limits.inspect({ open: me })).open?.left === 1);
    expect(work.begun).toBe(2);
    // As nginx logs a caller who left first.
    expect(statuses.sort()).toEqual([200, 200, 499]);
    expect(errors).toEqual([]);
    expect(codes()).toEqual([]);
  });

  it("refuses whoever waits when the limits close, and runs nothing for them", async () => {
    const { limits } = watchLimits({ open: concurrency(1, { overLimit: { waitUpTo: minute } }) });
    const limiter = honoLimiter(limits);
    const work = new Work();
    let arrived = 0;
    const app = new Hono();
    app.use(async (_c, next) => {
      arrived += 1;
      await next();
    });
    app.get("/", limiter({ open: byAddress }), async (c) => {
      await work.run();
      return c.text("done");
    });
    const listening = await Listening.start(app);
    const first = listening.begin("/");
    await until(() => work.begun === 1);
    const second = listening.begin("/");
    await until(() => arrived === 2);
    await settle();
    const closed = limits.close({ within: { seconds: 5 } });
    const { status, body } = await second.answer;
    expect([status, JSON.parse(body).reason]).toEqual([503, "CLOSING"]);
    expect(work.begun).toBe(1);
    work.end();
    expect((await first.answer).status).toBe(200);
    await closed;
  });

  it("tells a route all that its request holds, and nothing of what other limits hold", async () => {
    const { limits } = watchLimits({
      open: concurrency(3),
      all: rate(9, minute),
      other: concurrency(2),
    });
    const { limits: more } = watchLimits({ others: concurrency(3) });
    const [limiter, otherLimiter] = [honoLimiter(limits), honoLimiter(more)];
    const app = new Hono();
    app.get("/nothing", (c) => c.json({ held: limiter.held(c) ?? null }));
    app.use(limiter({ all: byAddress, open: byAddress }), otherLimiter({ others: byAddress }));
    app.get("/", limiter({ other: byAddress }), (c) => {
      const held = limiter.held(c);
      const lefts = Object.entries(held?.limits ?? {}).map(([name, limit]) => [name, limit?.left]);
      const others = Object.keys(otherLimiter.held(c)?.limits ?? {});
      return c.json({
        lefts,
        others,
        keys: Object.keys(held ?? {}),
        aborted: held?.signal?.aborted,
      });
    });
    const listening = await Listening.start(app);
    expect(JSON.parse((await listening.ask("/nothing")).body)).toEqual({ held: null });
    expect(JSON.parse((await listening.ask("/")).body)).toEqual({
      lefts: [
        ["all", 8],
        ["open", 2],
        ["other", 1],
      ],
      others: ["others"],
      keys: ["ok", "limits", "signal", "setCost"],
      aborted: false,
    });
  });

  it("of a WebSocket can't be seen, and the log says how to hold its place", async () => {
    const { limiter, left, notices } = limitOpen();
    const { limits: others, notices: ofOthers } = watchLimits({ all: rate(9, minute) });
    const app = new Hono();
    // As the helper of Hono answers it, before the server takes the connection over.
    app.get("/chat", limiter({ open: byAddress }), () => new Response());
    app.get("/refused", limiter({ open: byAddress }), (c) => c.text("no", 400));
    app.get("/ordinary", limiter({ open: byAddress }), ok);
    app.get("/empty", limiter({ open: byAddress }), (c) => c.body(null, 204));
    app.get("/counted", honoLimiter(others)({ all: byAddress }), () => new Response());
    const listening = await Listening.start(app);
    const headers = UPGRADE;
    for (const path of ["/refused", "/ordinary", "/empty", "/counted"])
      await listening.ask(path, { headers });
    expect(notices).toEqual([]);
    await listening.ask("/chat", { headers });
    await until(async () => (await left()) === 1);
    expect(ofOthers).toEqual([]);
    expect(notices).toMatchObject([
      {
        code: "WORK_END_NOT_SEEN",
        route: "GET /chat",
        message: expect.stringContaining("limits.hold()"),
      },
    ]);
  });
});
