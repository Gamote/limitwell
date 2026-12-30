import { describe, expect, it, vi } from "vitest";
import { Table } from "../../../test/table.ts";
import type { StoreCheck, StoreLimit } from "../store.ts";
import { exactRate, openWork, rateAtPace } from "../suite/limits.ts";
import { HOUR_MS } from "../suite/time.ts";
import { type DefineStoreOptions, defineStore } from "./define-store.ts";

const call = { signal: new AbortController().signal };
const limit = exactRate(2, HOUR_MS);

const createCheck = (number: number, ...limits: readonly StoreLimit[]): StoreCheck => {
  return { process: "one", number, limits, placeLastsMs: HOUR_MS };
};
const defineWith = (change: DefineStoreOptions["change"]) => defineStore({ name: "Books", change });

describe("defineStore()", () => {
  const change = () => {};

  it("has what it was given, and nothing in place of the rest", () => {
    const tell = vi.fn();
    const books = {
      name: "Books",
      change,
      deadline: { seconds: 2 },
      keptIn() {
        return { client: this, name: "shelf" };
      },
      findNotices: async () => ["The shelf is full"],
      onNotice: tell,
    };
    const store = defineStore(books);
    expect(store).toMatchObject({ name: "Books", deadline: { seconds: 2 } });
    expect(store.keptIn?.()).toEqual({ client: books, name: "shelf" });
    store.onNotice?.(change);
    expect(tell).toHaveBeenCalledWith(change);
    expect(defineStore({ name: "Books", change })).toEqual({ name: "Books" });
  });
});

describe("a mistake in `change` is a failure of the store that says what to do", () => {
  const now = Date.now();
  const mistakes: Record<string, [DefineStoreOptions["change"], string]> = {
    "no call of decide": [() => {}, "The `change` of Books came back without a call of `decide`"],
    "no list": [
      (_, decide) => decide("" as unknown as unknown[], now),
      'The `change` of Books gave `decide` "" for 2 keys. It takes a list with the text under each key, in the order of the keys, and null where there is none',
    ],
    "only what was there": [
      (_, decide) => decide([], now),
      "The `change` of Books gave `decide` 0 texts for 2 keys",
    ],
    "rows in place of texts": [
      (keys, decide) =>
        decide(
          keys.map(() => ({ value: "" })),
          now,
        ),
      "The `change` of Books gave `decide` an object for the key 1:exact-rate. It takes the text as it was saved, so keep it in a column for text",
    ],
    "no time": [
      (keys, decide) =>
        decide(
          keys.map(() => null),
          undefined as unknown as number,
        ),
      "The `change` of Books gave `decide` undefined as the time. It takes a number, the milliseconds since 1970",
    ],
    "a time as text": [
      (keys, decide) =>
        decide(
          keys.map(() => null),
          String(now) as unknown as number,
        ),
      `The \`change\` of Books gave \`decide\` "${now}" as the time`,
    ],
    "a time in seconds": [
      (keys, decide) =>
        decide(
          keys.map(() => null),
          1_800_000_000,
        ),
      "The `change` of Books gave `decide` 1800000000 as the time, which seems to be in seconds. It takes milliseconds",
    ],
  };

  it.each(Object.entries(mistakes))("%s", async (_, [change, message]) => {
    const asked = defineWith(change).check(createCheck(1, limit, openWork(1)), call);
    await expect(asked).rejects.toThrow(message);
  });

  it.each([
    ["was cut off", (text: string) => text.slice(0, -5)],
    ["is from somebody else", () => '{"secret":"abc"}'],
  ])("a text that %s: its key is named, and not the text", async (_, spoil) => {
    const table = new Table();
    const store = defineWith(table.connect());
    await store.check(createCheck(1, limit), call);
    for (const [key, row] of table.rows) table.rows.set(key, { ...row, value: spoil(row.value) });
    const error: Error = await store.check(createCheck(2, limit), call).then(
      () => expect.unreachable(),
      (thrown) => thrown,
    );
    expect(error.message).toBe(
      "The text under the key 1:exact-rate can't be read. Either something else has written there, or the text was cut off, such as by a column that is too short",
    );
    expect(error.cause).toBeUndefined();
  });
});

it("a remembered answer that can't be read: its key is named, and not the text", async () => {
  const table = new Table();
  const store = defineWith(table.connect());
  const reset = { process: "one", number: 5, limits: [limit] };
  await store.reset(reset, call);
  table.rows.set("1:call:one.5", { value: "secret", until: Number.POSITIVE_INFINITY });
  await expect(store.reset(reset, call)).rejects.toThrow(
    /^The text under the key 1:call:one\.5 can't be read\. Either something else has written there/,
  );
});

it("a text that can't be read fails only for those who need it, and not for others in the same step", async () => {
  const table = new Table();
  const store = defineWith(table.connect());
  const total = { ...exactRate(9, HOUR_MS), key: "total" };
  table.rows.set("1:exact-rate", { value: "secret", until: Number.POSITIVE_INFINITY });
  const [, broken, whole] = await Promise.allSettled([
    store.check(createCheck(1, total), call),
    store.check(createCheck(2, total, limit), call),
    store.check(createCheck(3, total), call),
  ]);
  expect(broken).toMatchObject({ status: "rejected" });
  expect(whole).toMatchObject({ value: { admitted: true, limits: [{ left: 7 }] } });
});

it.each([
  { what: "a correction", one: exactRate(9, HOUR_MS), other: exactRate(9, HOUR_MS) },
  { what: "the end of work", one: openWork(9), other: openWork(9) },
])("a text that can't be read: $what changes none of its counts", async ({ one, other }) => {
  const table = new Table();
  const store = defineWith(table.connect());
  const limits = [one, { ...other, key: "other" }];
  const checked = await store.check(createCheck(1, ...limits), call);
  table.rows.set("1:other", { value: "secret", until: Number.POSITIVE_INFINITY });
  const parts = limits.map((limit, i) => ({ limit, mark: checked.limits[i]?.mark ?? "", cost: 0 }));
  await expect(store.finish({ process: "one", number: 2, check: 1, parts }, call)).rejects.toThrow(
    "1:other can't be read",
  );
  expect(await store.inspect([one], call)).toMatchObject([{ left: 8 }]);
});

it("a call that comes twice in one step counts once, and hears the same", async () => {
  const store = defineWith(new Table().connect());
  const first = store.check(createCheck(1, limit), call);
  const reset = { process: "one", number: 2, limits: [limit] };
  const resets = [store.reset(reset, call), store.reset(reset, call)];
  await first;
  expect(await Promise.all(resets)).toEqual([true, true]);
});

it("a transaction that begins anew is decided anew, and the last time counts", async () => {
  const table = new Table();
  const change = table.connect();
  let isFirst = true;
  const store = defineWith((keys, decide, asked) => {
    if (isFirst)
      decide(
        keys.map(() => null),
        table.now(),
      );
    isFirst = false;
    return change(keys, decide, asked);
  });
  await defineWith(change).check(
    { ...createCheck(1, { ...limit, units: 2 }), process: "two" },
    call,
  );
  expect(await store.check(createCheck(1, limit), call)).toMatchObject({ admitted: false });
});

it("a check that is sent again after its answer is charged at each of its limits, or at none", async () => {
  const table = new Table();
  const store = defineWith(table.connect());
  const both = createCheck(1, exactRate(9, HOUR_MS), rateAtPace(9, HOUR_MS));
  const { limits: before } = await store.check(both, call);
  // Now one of them no longer has to know the first check.
  await store.check(createCheck(2, limit), call);
  table.moveClock(1000);
  const { limits } = await store.check(both, call);
  expect(limits.map(({ charged }) => charged)).toEqual([true, true]);
  const marks = limits.map(({ mark }) => mark);
  expect(marks).not.toEqual(before.map(({ mark }) => mark));
  // The next copy hears what holds now.
  const { limits: again } = await store.check(both, call);
  expect(again.map(({ mark }) => mark)).toEqual(marks);
});

it.each([
  { deadline: undefined, deadlineMs: 500 },
  { deadline: { seconds: 2 }, deadlineMs: 2000 },
])("hands on until when somebody waits: $deadlineMs ms", async ({ deadline, deadlineMs }) => {
  const change = vi.fn(new Table().connect());
  await defineStore({ name: "Table", deadline, change }).inspect([limit], call);
  const asked = { signal: call.signal, deadlineMs };
  expect(change).toHaveBeenCalledWith(["1:exact-rate"], expect.any(Function), asked);
});

describe("what stays in the database", () => {
  it("is nothing once work has ended that was open", async () => {
    const table = new Table();
    const store = defineWith(table.connect());
    const open = openWork(3);
    const { limits } = await store.check(createCheck(1, open), call);
    expect(table.rows.size).toBe(1);
    const parts = [{ limit: open, mark: limits[0]?.mark ?? "", cost: 0 }];
    await store.finish({ process: "one", number: 2, check: 1, parts }, call);
    expect(table.rows.size).toBe(0);
  });

  it("is told only what changes: where a reset finds nothing, that is the answer of the reset", async () => {
    const change = new Table().connect();
    const told: string[] = [];
    const store = defineWith((keys, decide, asked) => {
      const listen = (...read: Parameters<typeof decide>) => {
        const changed = decide(...read);
        told.push(...changed.map(({ key }) => key));
        return changed;
      };
      return change(keys, listen, asked);
    });
    await store.reset({ process: "one", number: 5, limits: [limit] }, call);
    expect(told).toEqual(["1:call:one.5"]);
  });

  it("names the end of each count, or two minutes for what can arrive again", async () => {
    const table = new Table();
    const store = defineWith(table.connect());
    const before = table.now();
    await store.check(createCheck(1, limit, rateAtPace(5, 1000)), call);
    const ends = Object.fromEntries(
      [...table.rows].map(([key, { until }]) => [key, until - before]),
    );
    expect(ends["1:exact-rate"]).toBeGreaterThanOrEqual(HOUR_MS);
    expect(ends["1:exact-rate"]).toBeLessThan(1.02 * HOUR_MS);
    expect(ends["1:rate-at-pace"]).toBeGreaterThanOrEqual(120_000);
    expect(ends["1:rate-at-pace"]).toBeLessThan(121_000);
  });
});
