import { afterEach, expect, it, vi } from "vitest";
import { WebExchange } from "./web-exchange.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

class TestExchange extends WebExchange {
  readonly caller = new AbortController();
  readonly status = 200;

  protected override get signal(): AbortSignal {
    return this.caller.signal;
  }
}

function open({ hasPieces = false } = {}) {
  const exchange = new TestExchange();
  const seen: boolean[] = [];
  const watch = () => exchange.onChange(() => seen.push(exchange.callerLeft));
  if (hasPieces) exchange.expectBody();
  return { exchange, seen, watch, leave: () => exchange.caller.abort() };
}

const endless = () =>
  new Response(
    new ReadableStream(
      { pull: (stream) => stream.enqueue(new Uint8Array(1)) },
      { highWaterMark: 0 },
    ),
  );

it("knows of a caller who has left before anybody wants to know", () => {
  const { exchange, watch, leave } = open();
  leave();
  watch();
  expect(exchange).toMatchObject({ callerLeft: true, isOver: true });
});

it("doesn't take the signal behind a whole answer for a caller who left", async () => {
  const { exchange, seen, watch, leave } = open();
  watch();
  await exchange.answer(new Response("ok"));
  leave();
  expect(exchange).toMatchObject({ callerLeft: false, isOver: true });
  expect(seen).not.toContain(true);
});

it.each([
  { how: "by its signal", end: (_answer: Response, leave: () => void) => leave() },
  { how: "by its answer", end: (answer: Response) => void answer.body?.cancel() },
])("knows of a caller who leaves within an answer, $how", async ({ end }) => {
  const { exchange, watch, leave } = open({ hasPieces: true });
  watch();
  const answer = await exchange.answer(endless());
  expect(exchange).toMatchObject({ callerLeft: false, streams: { areToEnd: true } });
  end(answer as Response, leave);
  while (exchange.streams.areToEnd) await new Promise((resolve) => setImmediate(resolve));
  expect(exchange).toMatchObject({ callerLeft: true, streams: { mayGoOn: true } });
});

it("lets nobody wait for an answer whose caller left before it came", async () => {
  const { exchange, watch, leave } = open({ hasPieces: true });
  watch();
  leave();
  void exchange.answer(endless());
  while (exchange.streams.areToEnd) await new Promise((resolve) => setImmediate(resolve));
  expect(exchange.streams).toEqual({ areToEnd: false, mayGoOn: true });
});

it("says whether an answer moves", async () => {
  const { exchange } = open({ hasPieces: true });
  const reader = ((await exchange.answer(endless())) as Response).body?.getReader();
  const hasMoved = exchange.watchTraffic();
  expect(hasMoved()).toBe(false);
  // The first ones were read before.
  for (let read = 0; read < 5; read += 1) await reader?.read();
  expect([hasMoved(), hasMoved()]).toEqual([true, false]);
  await reader?.cancel();
});

/** So do the responses of a server that builds a real one only when somebody needs it. */
function forgetHeadersWithBody(response: Response): Response {
  const { body } = response;
  const readBody = () => {
    Object.defineProperty(response, "headers", { value: new Headers() });
    return body;
  };
  return Object.defineProperty(response, "body", { get: readBody });
}

it("keeps headers that were set after an answer was made", async () => {
  const { exchange } = open({ hasPieces: true });
  const response = forgetHeadersWithBody(new Response("ok"));
  response.headers.set("x-left", "3");
  const sent = await exchange.answer(response);
  expect(sent?.headers.get("x-left")).toBe("3");
});

it("waits for no body of a route that ends after something else has answered", async () => {
  const { exchange } = open();
  await exchange.answer(new Response("too late"));
  exchange.expectBody();
  expect(exchange.streams).toEqual({ areToEnd: false, mayGoOn: false });
});

it("waits for no body of an answer that was sent already", async () => {
  const { exchange } = open({ hasPieces: true });
  const sent = Object.defineProperty(new Response("too late"), "body", {
    get: () => {
      throw new TypeError("Response body object should not be disturbed or locked");
    },
  });
  expect(await exchange.answer(sent)).toBe(sent);
  expect(exchange.streams.areToEnd).toBe(false);
});

it("knows of a caller who leaves within an answer when the app has asked for the signal, and nothing else waits", async () => {
  const { exchange, watch, leave } = open();
  watch();
  expect(exchange.showSignal()).toBe(true);
  await exchange.answer(endless());
  // Once more, within the stream.
  expect(exchange.showSignal()).toBe(true);
  leave();
  expect(exchange.callerLeft).toBe(true);
});

it("on Bun, sends the very answer that the app has made, unless more of it is to come", async () => {
  vi.stubGlobal("Bun", {});
  const { exchange } = open({ hasPieces: true });
  const whole = new Response("ok");
  expect(await exchange.answer(whole)).toBe(whole);
  expect(await whole.text()).toBe("ok");
  expect(exchange.streams.areToEnd).toBe(false);
  const { exchange: other } = open({ hasPieces: true });
  const reader = (await other.answer(endless()))?.body?.getReader();
  expect(other.streams.areToEnd).toBe(true);
  expect(await reader?.read()).toMatchObject({ done: false });
  await reader?.cancel();
});
