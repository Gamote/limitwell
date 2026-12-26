import { expect, it, onTestFinished, vi } from "vitest";
import { adapterOf } from "../src/adapter.ts";
import {
  Burst,
  concurrency,
  defineLimits,
  failures,
  memory,
  rate,
  type Store,
} from "../src/index.ts";
import { defineStore } from "../src/store.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { MINUTE, pass } from "./moved-time.ts";
import {
  countKept,
  readUsedAfterSmallCollections,
  readUsedMemory,
  readUsedSince,
} from "./used-memory.ts";

const AT_ONCE = 50;
const CALLERS = 500;
const ROUNDS = 5;
const IN_A_ROUND = 5000;

const about = () => ({ signal: new AbortController().signal, route: "GET /" });
const nextTurn = () => new Promise<void>((resolve) => void setImmediate(resolve));

function openLimits(store: Store = memory()) {
  const allowed = {
    open: concurrency(100),
    tries: failures(100, { minutes: 1 }),
    tokens: rate(1_000_000, { minutes: 1 }, { counts: "tokens" }),
  };
  return defineLimits(allowed, { store, log: () => undefined });
}
type Limits = ReturnType<typeof openLimits>;

async function hold(limits: Limits, open: string): Promise<void> {
  const held = await limits.hold({ open });
  if (!held.ok) throw new Error(held.reason);
  await nextTurn();
  await held.end();
}

/** As a framework does it. */
async function holdForFramework(limits: Limits, open: string): Promise<void> {
  const held = await adapterOf(limits).hold({ open }, about());
  if (!held.ok) throw new Error(held.reason);
  await nextTurn();
  await held.end();
}

/** As a framework does it that learns only from the answer what the request has cost. */
async function askAndCorrect(limits: Limits, tokens: string): Promise<void> {
  const says = { cost: { tokens: 5 }, route: () => "GET /", hasLeft: () => false };
  const asked = await adapterOf(limits).ask({ tokens }, () => says);
  await nextTurn();
  const work = asked.follow(about());
  work.setCost({ tokens: 1 });
  await work.end();
}

async function signIn(limits: Limits, tries: string): Promise<void> {
  const held = await limits.hold({ tries });
  if (!held.ok) throw new Error(held.reason);
  await nextTurn();
  await held.end({ failed: false });
}

async function runWithSignal(limits: Limits, open: string): Promise<void> {
  void (await limits.run({ open }, nextTurn, { signal: new AbortController().signal })).ok;
}

function openWithoutStore(): Limits {
  const store = new BreakableStore();
  store.network = Network.NO_CONNECTION;
  return openLimits(store);
}

/** Each answer takes a moment, as from a database. */
function openWithStore(): Limits {
  const counts = memory();
  const later = async <T>(answer: Promise<T>) => {
    await nextTurn();
    return answer;
  };
  return openLimits({
    name: "Database",
    check: (check, call) => later(counts.check(check, call)),
    finish: (finish, call) => later(counts.finish(finish, call)),
    renew: (renew, call) => later(counts.renew(renew, call)),
    pause: (pause, call) => later(counts.pause(pause, call)),
    inspect: (limits, call) => later(counts.inspect(limits, call)),
    reset: (reset, call) => later(counts.reset(reset, call)),
  });
}

/** How many bytes stay of each request, in the middle of a few rounds: in some of them Node collects by itself. */
async function measureWhatStays(limits: Limits, ask: typeof hold): Promise<number> {
  let asked = 0;
  const askMany = async (times: number) => {
    const until = asked + times;
    const askInTurn = async () => {
      while (asked < until) await ask(limits, `user ${asked++ % CALLERS}`);
    };
    await Promise.all(Array.from({ length: AT_ONCE }, askInTurn));
  };
  // As in an app that has run for a while: its lists are in old memory, and what they once held can stay there too.
  await askMany(IN_A_ROUND);
  for (let i = 0; i < 3; i++) readUsedMemory();
  const found: number[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const before = readUsedMemory();
    await askMany(IN_A_ROUND);
    found.push(((await readUsedAfterSmallCollections()) - before) / IN_A_ROUND);
  }
  return found.sort((a, b) => a - b)[Math.floor(ROUNDS / 2)] ?? Number.NaN;
}

// The bounds stand between what the counts themselves need, and what stays when any one thing keeps the requests too.
it.each([
  { what: "held work", ask: hold, atMost: 600 },
  { what: "work of run() with a signal", ask: runWithSignal, atMost: 600 },
  { what: "held work of a framework", ask: holdForFramework, atMost: 600 },
  { what: "a cost that is corrected", ask: askAndCorrect, atMost: 600 },
  {
    what: "a cost that is corrected without its store",
    ask: askAndCorrect,
    atMost: 600,
    open: openWithoutStore,
  },
  { what: "an attempt that succeeds", ask: signIn, atMost: 900 },
  { what: "work without its store", ask: hold, atMost: 600, open: openWithoutStore },
  { what: "an attempt over a store", ask: signIn, atMost: 1200, open: openWithStore },
])(
  "keeps nothing of $what in memory once it is over",
  async ({ ask, atMost, open = openLimits }) => {
    expect(await measureWhatStays(open(), ask)).toBeLessThan(atMost);
  },
);

it("forgets a rush that is over also when nobody asks any more", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const limits = defineLimits({ perUser: rate(5, { seconds: 1 }) }, { store: memory() });
  const ask = async (perUser: string) => void (await limits.take({ perUser })).ok;
  await ask("the first");
  const before = readUsedMemory();
  for (let i = 0; i < 5000; i++) await ask(`one of a rush, ${i}`);
  const atMost = (readUsedMemory() - before) / 4;
  await pass(MINUTE);
  expect(await readUsedSince(before, atMost)).toBeLessThanOrEqual(atMost);
});

it.each([
  { who: "has asked at a limit where one may have to wait", waits: false },
  { who: "has waited", waits: true },
])("forgets everybody who $who", async ({ waits }) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const room = { room: true, charged: true, left: 1, waitMs: 0, fullAgainMs: 0, mark: "" };
  const none = { ...room, room: false, charged: false, left: 0, waitMs: 1 };
  const waiting = new Set<string>();
  const store: Store = {
    name: "Keeps nothing",
    check: async ({ limits: [limit] }) => {
      const key = limit?.key ?? "";
      const admitted = !waits || waiting.delete(key);
      if (!admitted) waiting.add(key);
      return { admitted, limits: [admitted ? room : none] };
    },
    finish: async () => [],
    renew: async () => [],
    pause: async () => undefined,
    inspect: async (limits) => limits.map(() => room),
    reset: async () => true,
  };
  const calls = rate(5, { seconds: 1 }, { overLimit: { waitUpTo: { seconds: 5 } } });
  const limits = defineLimits({ calls }, { store, log: () => undefined });
  let callers = 0;
  const askOften = async (times: number) => {
    for (let i = 0; i < times; i += AT_ONCE) {
      const asked = Array.from({ length: AT_ONCE }, () =>
        limits.take({ calls: `caller ${++callers}` }),
      );
      await pass(1);
      for (const answer of await Promise.all(asked)) expect(answer.ok).toBe(true);
    }
  };
  await askOften(IN_A_ROUND);
  const before = readUsedMemory();
  await askOften(4 * IN_A_ROUND);
  // An empty list for each would be 125 or more.
  const atMost = 50 * 4 * IN_A_ROUND;
  expect(await readUsedSince(before, atMost)).toBeLessThanOrEqual(atMost);
});

it("forgets the checks that a database failed to answer, once none of them can arrive any more", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const change = () => Promise.reject(new Error("no connection"));
  const store = defineStore({ name: "Database", change });
  let number = 0;
  const fail = async (times: number) => {
    const { signal } = new AbortController();
    for (let i = 0; i < times; i++) {
      const check = { process: "one", number: ++number, limits: [], placeLastsMs: MINUTE };
      await store.check(check, { signal }).catch(() => undefined);
    }
  };
  await fail(1);
  const before = readUsedMemory();
  await fail(IN_A_ROUND);
  const atMost = (readUsedMemory() - before) / 4;
  await pass(2 * MINUTE);
  await fail(1);
  expect(await readUsedSince(before, atMost)).toBeLessThanOrEqual(atMost);
});

const createRequest = () => ({ url: "/reports", hasLeft: false, chunks: [1, 2, 3] });

it.each<{
  how: string;
  answer(limits: Limits, request: ReturnType<typeof createRequest>): Promise<unknown>;
}>([
  {
    how: "asks",
    answer: async (limits, request) => {
      const about = { route: () => request.url, hasLeft: () => request.hasLeft };
      return (await adapterOf(limits).ask({ tokens: "ada" }, () => about)).answer;
    },
  },
  {
    how: "holds",
    answer: async (limits, request) => {
      const { signal } = new AbortController();
      const [noWait, moves] = [() => request.hasLeft, () => request.chunks.length > 0];
      const options = { signal, route: request.url, noWait, moves };
      const held = await adapterOf(limits).hold({ open: "ada" }, options);
      if (held.ok) void held.end();
    },
  },
])(
  "keeps no request of a framework that $how while the store is still to answer",
  async ({ answer }) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const store = new BreakableStore();
    // A client keeps each question until it is answered, and what the question leads to.
    store.answersAfterMs = 10 * MINUTE;
    const limits = openLimits(store);
    const requests: WeakRef<object>[] = [];
    const answers = Array.from({ length: 4 }, () => {
      const request = createRequest();
      requests.push(new WeakRef(request));
      return answer(limits, request);
    });
    await pass(store.deadlineMs + 1);
    await Promise.all(answers);
    expect(await countKept(requests)).toBe(0);
  },
);

/** As a caller comes out of a header: V8 can keep a piece of a text together with all of it. */
function cutOut(name: string): string {
  const header = JSON.parse(JSON.stringify(`${"x".repeat(10_000)} ${name}`)) as string;
  return header.slice(10_001);
}

it.each(["exact", "atPace", "tries", "open"] as const)(
  "keeps no header out of which a caller was cut, at a limit that is %s",
  async (name) => {
    const allowed = {
      exact: rate(100, { hours: 1 }),
      atPace: rate(100, { hours: 1 }, { burst: Burst.WHOLE_LIMIT }),
      tries: failures(100, { hours: 1 }),
      open: concurrency(100),
    };
    const limits = defineLimits(allowed, { store: memory(), log: () => undefined });
    const holdFor = async (caller: string) => {
      const held = await adapterOf(limits).hold({ [name]: caller }, about());
      if (held.ok) await held.end({ failed: true });
    };
    for (let i = 0; i < CALLERS; i++) await holdFor(cutOut(`one of the first callers, ${i}`));
    const before = readUsedMemory();
    for (let i = 0; i < CALLERS; i++) await holdFor(cutOut(`one of the later callers, ${i}`));
    const atMost = 1000 * CALLERS;
    expect(await readUsedSince(before, atMost)).toBeLessThanOrEqual(atMost);
  },
);

it("keeps no header with work that lasts longer than its request", async () => {
  const limits = openLimits();
  const held: unknown[] = [];
  const before = readUsedMemory();
  for (let i = 0; i < CALLERS; i++)
    held.push(await limits.hold({ open: cutOut(`one of the callers, ${i}`) }));
  const used = await readUsedSince(before, 4000 * CALLERS);
  expect(used / held.length).toBeLessThanOrEqual(4000);
});
