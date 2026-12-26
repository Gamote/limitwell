import { Registry } from "@prometheus-io/client";
import { expect, it } from "vitest";
import { createCounter } from "./counter.ts";

const PASSED = { limiter: "shop", limit: "perUser", outcome: "PASSED" };

function open() {
  const registry = new Registry();
  const { metric, count } = createCounter("seen_total", "Seen", "outcome");
  registry.registerMetric(metric);
  const see = (outcome: string) => count("shop", "perUser", outcome);
  return { registry, metric, see };
}

/** How often each outcome was seen, as a page says it. */
async function read(registry: Registry): Promise<Record<string, number>> {
  return readPage(await registry.metrics());
}

function readPage(page: string): Record<string, number> {
  const lines = page.matchAll(
    /^seen_total\{limiter="shop",limit="perUser",outcome="(\w+)"\} (\d+)$/gm,
  );
  return Object.fromEntries([...lines].map(([, outcome, times]) => [outcome, Number(times)]));
}

it("shows everything once, however often it is read, also what is counted while a page is made", async () => {
  const { registry, see } = open();
  see("PASSED");
  see("PASSED");
  see("REFUSED");
  expect(await read(registry)).toEqual({ PASSED: 2, REFUSED: 1 });
  expect(await read(registry)).toEqual({ PASSED: 2, REFUSED: 1 });
  const page = registry.metrics();
  see("PASSED");
  expect(readPage(await page)).toEqual({ PASSED: 2, REFUSED: 1 });
  expect(await read(registry)).toEqual({ PASSED: 3, REFUSED: 1 });
});

it("says the same in two registries, whichever is read first", async () => {
  const { registry, metric, see } = open();
  const other = new Registry();
  other.registerMetric(metric);
  see("PASSED");
  expect(await read(registry)).toEqual({ PASSED: 1 });
  see("PASSED");
  expect(await read(other)).toEqual({ PASSED: 2 });
  expect(await read(registry)).toEqual({ PASSED: 2 });
});

it("begins anew when the app resets its metrics, also with what nobody has read yet", async () => {
  const { registry, see } = open();
  see("PASSED");
  await registry.metrics();
  see("PASSED");
  registry.resetMetrics();
  expect(await read(registry)).toEqual({});
  see("PASSED");
  expect(await read(registry)).toEqual({ PASSED: 1 });
});

it.each([
  ["in one object", [PASSED]],
  ["one by one", Object.values(PASSED)],
] as const)(
  "loses a line that the app takes out, also when nobody has read it yet, with its labels %s",
  async (_how, labels) => {
    const { registry, metric, see } = open();
    see("PASSED");
    see("REFUSED");
    Reflect.apply(metric.remove, metric, labels);
    expect(await read(registry)).toEqual({ REFUSED: 1 });
    see("PASSED");
    expect(await read(registry)).toEqual({ PASSED: 1, REFUSED: 1 });
  },
);

it("adds to what the app writes itself, such as a line that is there before the first request", async () => {
  const { registry, metric, see } = open();
  metric.inc(PASSED, 0);
  expect(await read(registry)).toEqual({ PASSED: 0 });
  see("PASSED");
  metric.inc(PASSED, 3);
  expect(await read(registry)).toEqual({ PASSED: 4 });
});
