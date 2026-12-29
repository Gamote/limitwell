import { setTimeout as sleep } from "node:timers/promises";
import { concurrency, rate } from "limitwell";
import { redirect } from "next/navigation.js";
import { afterEach, expect, it, vi } from "vitest";
import { nextLimiter } from "../src/index.ts";
import {
  askTimes,
  byAddress,
  makeRequest,
  minute,
  ok,
  settle,
  stopTime,
  visitor,
  Work,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.useRealTimers();
});

/** One export at a time. */
function limitExports() {
  const watched = watchLimits({ exports: concurrency(1), perVisitor: rate(99, minute) });
  const open = async () =>
    1 - ((await watched.limits.inspect({ exports: visitor })).exports?.left ?? 0);
  return { ...watched, open, limiter: nextLimiter(watched.limits) };
}

it("holds a place until the last piece of a streamed answer is out", async () => {
  const { limiter, open, notices } = limitExports();
  let controller: ReadableStreamDefaultController | undefined;
  const body = new ReadableStream({
    start: (given) => {
      controller = given;
    },
  });
  const GET = limiter({ exports: byAddress }, () => new Response(body, { status: 206 }));
  const answer = await GET(makeRequest(), {});
  controller?.enqueue(new TextEncoder().encode("a"));
  expect([answer.status, await open()]).toEqual([206, 1]);
  expect(await askTimes(1, GET)).toEqual([429]);
  controller?.close();
  expect(await answer.text()).toBe("a");
  expect(await open()).toBe(0);
  expect(notices).toEqual([]);
});

it.each<{ way: string; handler: () => Response; says: string }>([
  { way: "an error", handler: () => JSON.parse("{"), says: "JSON" },
  { way: "an answer that is thrown", handler: () => redirect("/there"), says: "NEXT_REDIRECT" },
])("gives the place back after $way", async ({ handler, says }) => {
  const { limiter, open } = limitExports();
  await expect(limiter({ exports: byAddress }, handler)(makeRequest(), {})).rejects.toThrow(says);
  expect(await open()).toBe(0);
});

it("gives the place back after an answer that nobody can send any more", async () => {
  const { limits, open } = limitExports();
  const limiter = nextLimiter(limits, { headers: true });
  const GET = limiter({ exports: byAddress, perVisitor: byAddress }, async () => {
    const read = await fetch("data:,used");
    await read.text();
    return read;
  });
  expect((await GET(makeRequest(), {})).bodyUsed).toBe(true);
  expect(await open()).toBe(0);
});

it("gives the place back when the caller leaves a stream", async () => {
  const { limiter, open, notices } = limitExports();
  const leaving = new AbortController();
  const GET = limiter({ exports: byAddress }, (request) => {
    const signal = limiter.held(request)?.signal;
    const body = new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode("a"));
        signal?.addEventListener("abort", () => controller.close());
      },
    });
    return new Response(body);
  });
  const answer = await GET(makeRequest("/", { signal: leaving.signal }), {});
  await answer.body?.getReader().read();
  expect(await open()).toBe(1);
  leaving.abort();
  await settle();
  expect(await open()).toBe(0);
  expect(notices).toEqual([]);
});

it.each<{ how: string; stop: (signal: AbortSignal) => Promise<unknown> }>([
  { how: "with the reason of its signal", stop: async (signal) => signal.throwIfAborted() },
  { how: "in work of Node", stop: (signal) => sleep(1000, undefined, { signal }) },
])("throws nothing for the log when its work stops $how", async ({ stop }) => {
  const { limiter, open } = limitExports();
  const leaving = new AbortController();
  const GET = limiter({ exports: byAddress }, async (request) => {
    const signal = limiter.held(request)?.signal;
    leaving.abort();
    if (signal !== undefined) await stop(signal);
    return ok();
  });
  expect((await GET(makeRequest("/", { signal: leaving.signal }), {})).status).toBe(499);
  expect(await open()).toBe(0);
});

it("throws what stopped another request, whose caller has left, to a caller who still waits", async () => {
  const { limiter } = limitExports();
  const leaving = new AbortController();
  let reason: unknown;
  const stopped = limiter({ exports: byAddress }, (request) => {
    const signal = limiter.held(request)?.signal;
    leaving.abort();
    reason = signal?.reason;
    return ok();
  });
  await stopped(makeRequest("/", { signal: leaving.signal }), {});
  const GET = limiter({ exports: byAddress }, () => Promise.reject(reason));
  await expect(GET(makeRequest(), {})).rejects.toMatchObject({ statusCode: 499 });
});

it("still throws an error of the app when the caller has left", async () => {
  const { limiter, open } = limitExports();
  const leaving = new AbortController();
  const GET = limiter({ exports: byAddress }, async () => {
    leaving.abort();
    throw new Error("no database");
  });
  const answer = GET(makeRequest("/", { signal: leaving.signal }), {});
  await expect(answer).rejects.toThrow("no database");
  expect(await open()).toBe(0);
});

it.each([
  { runWhenCallerLeft: true, ran: 1, status: 200 },
  { runWhenCallerLeft: false, ran: 0, status: 499 },
])(
  "runs $ran times for a caller who has left already, with runWhenCallerLeft: $runWhenCallerLeft",
  async ({ runWhenCallerLeft, ran, status }) => {
    const { limiter } = limitExports();
    let runs = 0;
    const handler = () => {
      runs += 1;
      return ok();
    };
    const POST = limiter({ exports: byAddress }, handler, { runWhenCallerLeft });
    const answer = await POST(makeRequest("/", { signal: AbortSignal.abort() }), {});
    expect([answer.status, runs]).toEqual([status, ran]);
  },
);

it("stops at once for a `HEAD`, whose answer has no body", async () => {
  const { limiter, open } = limitExports();
  const GET = limiter({ exports: byAddress }, (request) => {
    const signal = limiter.held(request)?.signal;
    const start = (controller: ReadableStreamDefaultController) =>
      signal?.addEventListener("abort", () => controller.close());
    return new Response(new ReadableStream({ start }));
  });
  const answer = await GET(makeRequest("/", { method: "HEAD" }), {});
  await settle();
  expect([answer.status, answer.body, await open()]).toEqual([200, null, 0]);
});

it("lets whoever waits in when there is room, and runs nothing for those who are gone or too late", async () => {
  const { limits, notices } = watchLimits({
    exports: concurrency(1, { overLimit: { waitUpTo: { seconds: 3 } } }),
  });
  const limiter = nextLimiter(limits);
  const work = new Work();
  const GET = limiter({ exports: byAddress }, async () => {
    await work.run();
    return ok();
  });
  const leaving = new AbortController();
  const first = GET(makeRequest(), {});
  await settle();
  const gone = GET(makeRequest("/", { signal: leaving.signal }), {});
  const second = GET(makeRequest(), {});
  await settle();
  leaving.abort();
  expect((await gone).status).toBe(499);
  work.end();
  await first;
  await vi.waitUntil(() => work.begun === 2);
  const late = GET(makeRequest(), {});
  await settle();
  const closing = limits.close({ within: { seconds: 1 } });
  expect((await late).status).toBe(503);
  work.end();
  expect((await second).status).toBe(200);
  await closing;
  expect(work.begun).toBe(2);
  expect(notices).toEqual([]);
});

it("gives a place back 30 seconds after its caller has left a stream that goes on, and says so", async () => {
  const { limiter, open, notices } = limitExports();
  stopTime();
  const leaving = new AbortController();
  const endless = new ReadableStream({
    pull: async (controller) => {
      await settle();
      controller.enqueue(new TextEncoder().encode("a"));
    },
  });
  const GET = limiter({ exports: byAddress }, () => new Response(endless));
  const answer = await GET(makeRequest("/exports/7", { signal: leaving.signal }), {});
  await answer.body?.getReader().read();
  leaving.abort();
  await vi.advanceTimersByTimeAsync(29_000);
  expect(await open()).toBe(1);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await open()).toBe(0);
  expect(notices).toMatchObject([
    {
      code: "WORK_END_NOT_SEEN",
      route: "GET /exports/7",
      message: expect.stringContaining("limiter.held(request)?.signal"),
    },
  ]);
});
