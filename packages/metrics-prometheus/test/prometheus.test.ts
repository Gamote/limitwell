import { Counter, type Histogram, Registry } from "@prometheus-io/client";
import {
  concurrency,
  defineLimits,
  LimitError,
  memory,
  NoticeCode,
  Outcome,
  rate,
  type Store,
  skip,
} from "limitwell";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prometheus } from "../src/index.ts";

const SECOND = 1000;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
});
afterEach(() => {
  vi.useRealTimers();
});

/** `memory()`, with an answer that takes 2 ms. */
function slowStore(): Store {
  const store = memory();
  const check = store.check.bind(store);
  return Object.assign(store, {
    check: async (...asked: Parameters<Store["check"]>) => {
      const answer = await check(...asked);
      await new Promise((resolve) => setTimeout(resolve, 2));
      return answer;
    },
  });
}

function openLimits(registry: Registry, name: string, store: Store = memory()) {
  const options = { name, store, observe: [prometheus(registry)], log: () => undefined };
  return defineLimits(
    {
      perUser: rate(2, { minutes: 1 }),
      open: concurrency(1, { overLimit: { waitUpTo: { seconds: 30 } } }),
    },
    options,
  );
}

/** The lines with numbers, without the buckets of the histograms. */
async function read(registry: Registry): Promise<readonly string[]> {
  const lines = (await registry.metrics()).split("\n");
  return lines.filter((line) => line !== "" && !/^#|_bucket\{/.test(line));
}

/** Of each histogram the first bucket that holds everything that was measured. */
async function findSmallestBuckets(registry: Registry): Promise<Record<string, number>> {
  const text = await registry.metrics();
  const count = (name: string) => new RegExp(`^${name}_count\\{.*\\} (\\d+)$`, "m").exec(text)?.[1];
  const found: Record<string, number> = {};
  for (const [, name = "", most, held] of text.matchAll(
    /^(\w+)_bucket\{.*le="([\d.]+)".*\} (\d+)$/gm,
  ))
    if (held === count(name)) found[name] ??= Number(most);
  return found;
}

it("counts and measures everything that is listed, under the names and labels that are listed, and names no caller", async () => {
  const registry = new Registry();
  const limits = openLimits(registry, "shop", slowStore());
  const after = async <Value>(ms: number, answer: Promise<Value>) => {
    await vi.advanceTimersByTimeAsync(ms);
    return answer;
  };
  await after(20, limits.take({ perUser: "ada@example.com" }));
  const held = await after(20, limits.hold({ open: "ada@example.com", perUser: skip }));
  const waits = [1, 2].map(() => limits.hold({ open: "ada@example.com" }));
  await vi.advanceTimersByTimeAsync(2 * SECOND);
  expect(await read(registry)).toEqual(
    expect.arrayContaining([
      'limitwell_open{limiter="shop",limit="open"} 1',
      'limitwell_open{limiter="shop",limit="perUser"} 0',
      'limitwell_waiting{limiter="shop",limit="open"} 2',
      'limitwell_waiting{limiter="shop",limit="perUser"} 0',
    ]),
  );
  if (held.ok) void held.end();
  for (const waiting of waits) {
    const next = await after(SECOND, waiting);
    if (next.ok) void next.end();
  }
  await after(20, limits.take({ perUser: "ada@example.com" }));
  await after(20, limits.hold({ perUser: "ada@example.com", open: skip }));
  const left = AbortSignal.abort();
  await after(20, limits.take({ perUser: "ada@example.com" }, { signal: left }));
  void limits.take({ perUser: undefined as never });
  await vi.advanceTimersByTimeAsync(20);
  const seconds = (name: string, of: readonly string[]) =>
    of.filter((line) => line.startsWith(name)).map((line) => Number(line.split(" ")[1]));
  const lines = await read(registry);
  expect(
    lines.filter((line) => !/_sum|^limitwell_(decisions|notices)_total.* 0$/.test(line)),
  ).toEqual([
    'limitwell_decisions_total{limiter="shop",limit="perUser",outcome="PASSED"} 3',
    'limitwell_decisions_total{limiter="shop",limit="perUser",outcome="REFUSED"} 1',
    'limitwell_decisions_total{limiter="shop",limit="perUser",outcome="SKIPPED"} 1',
    'limitwell_decisions_total{limiter="shop",limit="open",outcome="PASSED"} 1',
    'limitwell_decisions_total{limiter="shop",limit="open",outcome="WAITED"} 2',
    'limitwell_decisions_total{limiter="shop",limit="open",outcome="SKIPPED"} 1',
    'limitwell_refused_total{limiter="shop",limit="perUser",reason="OVER_LIMIT"} 1',
    'limitwell_refused_total{limiter="shop",reason="CALLER_LEFT"} 1',
    'limitwell_waited_seconds_count{limiter="shop"} 2',
    'limitwell_store_seconds_count{limiter="shop"} 7',
    'limitwell_held_seconds_count{limiter="shop"} 3',
    'limitwell_open{limiter="shop",limit="perUser"} 0',
    'limitwell_open{limiter="shop",limit="open"} 0',
    'limitwell_waiting{limiter="shop",limit="perUser"} 0',
    'limitwell_waiting{limiter="shop",limit="open"} 0',
    'limitwell_notices_total{limiter="shop",code="CALLER_MISSING"} 1',
  ]);
  expect(seconds("limitwell_waited_seconds_sum", lines)).toEqual([expect.closeTo(5, 0)]);
  expect(seconds("limitwell_held_seconds_sum", lines)).toEqual([expect.closeTo(4, 0)]);
  // Seven requests, and the two that waited asked the store twice, for 2 milliseconds each time.
  expect(seconds("limitwell_store_seconds_sum", lines)).toEqual([expect.closeTo(0.018, 5)]);
  expect(await registry.metrics()).not.toContain("ada");
  expect(await findSmallestBuckets(registry)).toEqual({
    limitwell_waited_seconds: 5,
    limitwell_store_seconds: 0.005,
    limitwell_held_seconds: 5,
  });
});

it("needs the registry of the app, and says so", () => {
  expect(() => prometheus(undefined as never)).toThrow("prometheus() needs the registry");
});

describe("the ranges of its histograms", () => {
  type Options = Parameters<typeof prometheus>[1];
  const DEFAULTS = {
    waited: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    store: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
    held: [0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 60, 300, 900],
  };
  const HOURS = [60, 900, 3600, 7200];

  /** Work of 100 minutes, after a wait of 3 seconds and 2 ms in the store. */
  async function measure(registry: Registry, options?: Options) {
    const observer = prometheus(registry, options);
    const decided = { limiter: "files", ok: true, limits: [], waitedMs: 3000, storeMs: 2 };
    observer.decision?.(decided);
    observer.ended?.({ limiter: "files", limits: [], heldMs: 6_000_000 });
    const ends = (await registry.metrics()).matchAll(
      /^limitwell_(\w+)_seconds_bucket\{le="(.+?)"/gm,
    );
    const found: Record<string, string[]> = {};
    for (const [, name = "", end = ""] of ends) found[name] = [...(found[name] ?? []), end];
    return found;
  }

  it.each<{ what: string; options: Options; ranges: typeof DEFAULTS }>([
    { what: "nothing", options: undefined, ranges: DEFAULTS },
    { what: "nothing in its options", options: {}, ranges: DEFAULTS },
    {
      what: "one of them",
      options: { buckets: { held: HOURS } },
      ranges: { ...DEFAULTS, held: HOURS },
    },
    {
      what: "all of them",
      options: { buckets: { waited: [1], store: [0.002, 0.2], held: HOURS } },
      ranges: { waited: [1], store: [0.002, 0.2], held: HOURS },
    },
  ])(
    "are those that the app writes, and the defaults for the rest, when it writes $what",
    async ({ options, ranges }) => {
      const withRest = (ends: readonly number[]) => [...ends.map(String), "+Inf"];
      expect(await measure(new Registry(), options)).toEqual({
        waited: withRest(ranges.waited),
        store: withRest(ranges.store),
        held: withRest(ranges.held),
      });
    },
  );

  it("show how long work of hours took", async () => {
    const registry = new Registry();
    await measure(registry, { buckets: { held: HOURS } });
    expect(await findSmallestBuckets(registry)).toMatchObject({ limitwell_held_seconds: 7200 });
  });

  it.each<{ what: string; options: unknown; says: string }>([
    {
      what: "fall",
      options: { buckets: { held: [60, 900, 300] } },
      says: "buckets.held has 300 after 900. Write where each range ends, in seconds, above 0 and rising",
    },
    {
      what: "stay",
      options: { buckets: { held: [60, 60] } },
      says: "buckets.held has 60 after 60",
    },
    {
      what: "begin at 0",
      options: { buckets: { waited: [0, 1] } },
      says: "buckets.waited begins with 0",
    },
    {
      what: "are below 0",
      options: { buckets: { store: [-1] } },
      says: "buckets.store begins with -1",
    },
    {
      what: "never end",
      options: { buckets: { held: [60, Number.POSITIVE_INFINITY] } },
      says: "buckets.held has Infinity after 60",
    },
    {
      what: "are no number",
      options: { buckets: { held: [60, 900, Number.NaN] } },
      says: "has NaN after 900",
    },
    { what: "are text", options: { buckets: { held: ["60"] } }, says: 'begins with "60"' },
    { what: "are lists", options: { buckets: { held: [HOURS] } }, says: "begins with a list" },
    {
      what: "have a gap",
      options: { buckets: { held: Object.assign([60], { 2: 900 }) } },
      says: "has undefined after 60",
    },
    { what: "are none", options: { buckets: { held: [] } }, says: "buckets.held is an empty list" },
    { what: "are no list", options: { buckets: { held: 60 } }, says: "buckets.held is 60" },
    { what: "are null", options: { buckets: { held: null } }, says: "buckets.held is null" },
    {
      what: "have a name that no histogram has",
      options: { buckets: { holds: HOURS } },
      says: 'buckets has no option "holds". It has waited, store, held',
    },
    {
      what: "have no name",
      options: { buckets: HOURS },
      says: "buckets takes its options as an object, such as { waited: … }, and not as a list",
    },
    {
      what: "stand under another name",
      options: { bucket: { held: HOURS } },
      says: 'prometheus() has no option "bucket". It has buckets',
    },
    {
      what: "stand alone",
      options: HOURS,
      says: "prometheus() takes its options as an object, such as { buckets: … }, and not as a list",
    },
    {
      what: "come later",
      options: { buckets: Promise.resolve({ held: HOURS }) },
      says: "and not as a promise",
    },
  ])(
    "are refused at the start when they $what, and nothing of it stays",
    async ({ options, says }) => {
      const registry = new Registry();
      const start = () => prometheus(registry, options as never);
      expect(start).toThrow(LimitError);
      expect(start).toThrow(says);
      expect(await registry.metrics()).toBe("\n");
      expect(await measure(registry)).toHaveProperty("held.length", DEFAULTS.held.length + 1);
    },
  );

  it.each<{ what: string; first: Options; second: Options }>([
    {
      what: "the same numbers in another list",
      first: { buckets: { held: HOURS } },
      second: { buckets: { held: [...HOURS] } },
    },
    { what: "the defaults", first: undefined, second: { buckets: DEFAULTS } },
  ])("may be asked for again in the same registry: $what", ({ first, second }) => {
    const registry = new Registry();
    const observer = prometheus(registry, first);
    expect(prometheus(registry, second)).toBe(observer);
  });

  it.each<{ what: string; first: Options; second: Options; says: string }>([
    {
      what: "as many other numbers",
      first: { buckets: { waited: [1, 5, 9] } },
      second: { buckets: { waited: [1, 6, 9] } },
      says: "buckets.waited has to be the same in every prometheus() for one registry. The first has [1, 5, 9], this one [1, 6, 9]",
    },
    {
      what: "some after none",
      first: undefined,
      second: { buckets: { store: [1] } },
      says: "buckets.store",
    },
    {
      what: "none after some",
      first: { buckets: { held: HOURS } },
      second: undefined,
      says: "buckets.held",
    },
  ])(
    "can't be others in the same registry, also once it was cleared: $what",
    async ({ first, second, says }) => {
      const registry = new Registry();
      const before = await measure(registry, first);
      const again = () => prometheus(registry, second);
      expect(again).toThrow(LimitError);
      expect(again).toThrow(says);
      expect(await measure(registry, first)).toEqual(before);
      registry.clear();
      expect(again).toThrow(says);
    },
  );

  it("stay as they were when the app changes its list later, or the one that the registry shows", async () => {
    const registry = new Registry();
    const held = [60];
    const before = await measure(registry, { buckets: { held } });
    held.push(900);
    const shown = registry.getSingleMetric("limitwell_held_seconds") as Histogram & {
      buckets: number[];
    };
    expect(() => shown.buckets.push(900)).toThrow(TypeError);
    expect(await measure(registry, { buckets: { held: [60] } })).toEqual(before);
  });

  it.each<Options>([undefined, {}, { buckets: {} }])(
    "aren't taken from Object.prototype: %o",
    async (options) => {
      const registry = new Registry();
      const polluted = Object.prototype as { buckets?: unknown; held?: unknown };
      polluted.buckets = { held: [1] };
      polluted.held = [2];
      try {
        prometheus(registry, options);
      } finally {
        delete polluted.buckets;
        delete polluted.held;
      }
      expect(await measure(registry)).toHaveProperty("held.length", DEFAULTS.held.length + 1);
    },
  );
});

describe("one registry", () => {
  it("takes several limiters, also two of the same name, whose numbers add up", async () => {
    const registry = new Registry();
    const all = ["shop", "mails", "mails"].map((name) => openLimits(registry, name));
    for (const limits of all) {
      void (await limits.take({ perUser: "ada" })).ok;
      await limits.hold({ open: "ada" });
    }
    const lines = await read(registry);
    expect(lines).toEqual(
      expect.arrayContaining([
        'limitwell_decisions_total{limiter="shop",limit="perUser",outcome="PASSED"} 1',
        'limitwell_decisions_total{limiter="mails",limit="perUser",outcome="PASSED"} 2',
        'limitwell_open{limiter="shop",limit="open"} 1',
        'limitwell_open{limiter="mails",limit="open"} 2',
      ]),
    );
    // What is open now is read anew each time, and doesn't add up from one reading to the next.
    expect(await read(registry)).toEqual(lines);
  });

  it("shows each notice as 0 from the start of a limiter, and counts on when another one of its name starts", async () => {
    const registry = new Registry();
    const readNotices = async () => {
      const lines = await read(registry);
      return lines.filter((line) => line.startsWith("limitwell_notices_total")).sort();
    };
    const all = (limiter: string, missing: number) =>
      Object.values(NoticeCode)
        .map((code) => {
          const times = code === NoticeCode.CALLER_MISSING ? missing : 0;
          return `limitwell_notices_total{limiter="${limiter}",code="${code}"} ${times}`;
        })
        .sort();
    const shop = openLimits(registry, "shop");
    expect(await readNotices()).toEqual(all("shop", 0));
    void (await shop.take({ perUser: "" })).ok;
    const again = openLimits(registry, "shop");
    openLimits(registry, "mails");
    expect(await readNotices()).toEqual([...all("mails", 0), ...all("shop", 1)]);
    void (await again.take({ perUser: "" })).ok;
    expect(await readNotices()).toEqual([...all("mails", 0), ...all("shop", 2)]);
  });

  it("shows each outcome of each limit as 0 from the start of a limiter, so that an alert sees the first refusal", async () => {
    const registry = new Registry();
    const readDecisions = async () => {
      const lines = await read(registry);
      return lines.filter((line) => line.startsWith("limitwell_decisions_total")).sort();
    };
    const all = (passed: number) =>
      ["perUser", "open"]
        .flatMap((limit) =>
          Object.values(Outcome).map((outcome) => {
            const times = limit === "perUser" && outcome === Outcome.PASSED ? passed : 0;
            return `limitwell_decisions_total{limiter="shop",limit="${limit}",outcome="${outcome}"} ${times}`;
          }),
        )
        .sort();
    const shop = openLimits(registry, "shop");
    expect(await readDecisions()).toEqual(all(0));
    void (await shop.take({ perUser: "ada" })).ok;
    openLimits(registry, "shop");
    expect(await readDecisions()).toEqual(all(1));
  });

  it("shows nothing as open or waiting for a limiter that is closed, and keeps what it counted", async () => {
    const registry = new Registry();
    const [shop, mails] = [openLimits(registry, "shop"), openLimits(registry, "mails")];
    for (const limits of [shop, mails]) void (await limits.take({ perUser: "ada" })).ok;
    await shop.close({ within: { seconds: 1 } });
    const lines = await read(registry);
    const about = (name: string) => lines.filter((line) => line.startsWith(name));
    expect(about("limitwell_open")).toEqual([
      'limitwell_open{limiter="mails",limit="perUser"} 0',
      'limitwell_open{limiter="mails",limit="open"} 0',
    ]);
    expect(about("limitwell_waiting")).toHaveLength(2);
    expect(about("limitwell_decisions_total").filter((line) => !line.endsWith(" 0"))).toEqual([
      'limitwell_decisions_total{limiter="shop",limit="perUser",outcome="PASSED"} 1',
      'limitwell_decisions_total{limiter="mails",limit="perUser",outcome="PASSED"} 1',
    ]);
  });

  it("has one observer, which goes on after the registry was cleared, and another registry has its own", async () => {
    const [registry, other] = [new Registry(), new Registry()];
    const observer = prometheus(registry);
    expect(prometheus(registry)).toBe(observer);
    expect(prometheus(other)).not.toBe(observer);
    registry.clear();
    const limits = openLimits(registry, "shop");
    void (await limits.take({ perUser: "ada" })).ok;
    expect(await read(registry)).toContain(
      'limitwell_decisions_total{limiter="shop",limit="perUser",outcome="PASSED"} 1',
    );
    expect(await read(other)).toEqual([]);
  });

  it.each([
    ["Prometheus", Registry.PROMETHEUS_CONTENT_TYPE],
    ["OpenMetrics", Registry.OPENMETRICS_CONTENT_TYPE],
  ])(
    "shows each line once when a limiter starts after somebody has read the page, in the format of %s",
    async (_format, type) => {
      const registry = new Registry(type);
      for (const name of ["shop", "mails"]) {
        const limits = openLimits(registry, name);
        void (await limits.take({ perUser: "ada" })).ok;
        await registry.metrics();
      }
      const lines = await read(registry);
      expect(lines).toContain(
        'limitwell_decisions_total{limiter="mails",limit="perUser",outcome="PASSED"} 1',
      );
      expect(lines).toEqual([...new Set(lines)]);
    },
  );

  it("says so at the start when a name is taken by something else", () => {
    const registry = new Registry();
    new Counter({ name: "limitwell_notices_total", help: "Of the app", registers: [registry] });
    expect(() => prometheus(registry)).toThrow("limitwell_notices_total");
  });
});
