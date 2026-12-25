import { expect, it } from "vitest";
import {
  charge,
  countNow,
  emptyCount,
  endPlace,
  openPlace,
  pauseCount,
} from "../../counting/count.js";
import type { StoreLimit } from "../store.js";
import { createRandom } from "../suite/random.js";
import { endAtPaceMs, LimitCounts } from "./limit-counts.js";

const SECOND = 1000;
const LIMIT: StoreLimit = {
  kind: "RATE",
  limiter: "app",
  name: "perUser",
  key: "perUser",
  units: 1,
  size: 1,
  microsecondsPerUnit: 1_000_000,
  countsForMs: 0,
  groupMs: 0,
  tellFrees: false,
  enforced: true,
};

/** After a rush of callers, each of whom uses up a limit of one request in a second. */
function afterRush(callers: number) {
  const counts = new LimitCounts(callers + 1, () => undefined);
  const put = (key: string, now: number) =>
    counts.put(key, charge(countNow(undefined, LIMIT, now), LIMIT, 1));
  for (let i = 0; i < callers; i++) put(`caller ${i}`, 0);
  return { counts, put };
}

it("forgets a few of a rush that is over with each request, so that none pays for all of it", () => {
  const { counts, put } = afterRush(100);
  put("later", 5 * SECOND);
  expect(counts.size).toBeLessThan(100);
  expect(counts.size).toBeGreaterThan(90);
  for (let i = 0; i < 40; i++) put("later", 5 * SECOND);
  expect(counts.size).toBe(1);
});

it("forgets what is over also without a request, and nothing else", () => {
  const { counts, put } = afterRush(100);
  put("later", 5 * SECOND);
  counts.forgetOver(5 * SECOND, 1000);
  expect(counts.size).toBe(1);
  expect(counts.get("later")).toBeDefined();
});

/** Callers at a pace of a unit per second, and when each would be back to nothing. */
function openFullCounts(maxCallers: number) {
  const forgotten: string[] = [];
  const counts = new LimitCounts(maxCallers, () => undefined);
  const ends = new Map<string, number>();
  const limit = { ...LIMIT, size: 1000 };
  const ask = (key: string, now: number, units = 1) => {
    const count = charge(countNow(counts.get(key), limit, now), limit, units);
    counts.put(key, count);
    ends.set(key, now + endAtPaceMs(count));
    const gone = [...ends].filter(([known]) => counts.get(known) === undefined);
    for (const [known] of gone) ends.delete(known);
    forgotten.push(...gone.map(([known]) => known));
    return gone.map(([known, end]) => ({ known, end }));
  };
  return { counts, ends, forgotten, ask };
}

it("when it is full, the one goes that has used least, however often the others have come again", () => {
  const below = createRandom(1);
  const { counts, ends, forgotten, ask } = openFullCounts(20);
  for (let i = 0; i < 3000; i++) {
    const now = i * 10;
    const gone = ask(`caller ${below(40)}`, now, 1 + below(5));
    const least = Math.min(...ends.values());
    // Those of the same second stand side by side.
    for (const { end } of gone) expect(end - least).toBeLessThan(SECOND);
    expect(counts.size).toBeLessThanOrEqual(20);
  }
  expect(forgotten.length).toBeGreaterThan(300);
});

it("of those who end in the same second, one goes who hasn't come again", () => {
  const { forgotten, ask } = openFullCounts(3);
  for (const key of ["ada", "bob", "cy", "ada", "bob"]) ask(key, 0, key === "cy" ? 0.4 : 0.2);
  ask("dee", 0, 0.4);
  expect(forgotten).toEqual(["cy"]);
});

it("knows at once who has given back what it had used, and never lets one with open work go", () => {
  const { counts, forgotten, ask } = openFullCounts(3);
  ask("ada", 0, 10);
  ask("bob", 0, 5);
  ask("cy", 0, 1);
  counts.put("ada", charge(countNow(undefined, LIMIT, 0), LIMIT, 2));
  counts.put("cy", openPlace(countNow(counts.get("cy"), LIMIT, 0), "place", 1));
  ask("dee", 0, 7);
  ask("eve", 0, 7);
  expect(forgotten).toEqual(["ada", "bob"]);
});

it("forgets a caller whose places took parts of a unit, once the last of them has ended", () => {
  const counts = new LimitCounts(10, () => undefined);
  const ada = countNow(undefined, LIMIT, 0);
  const bob = pauseCount(countNow(undefined, LIMIT, 0), SECOND);
  // Added up and taken off again, these leave a rest above 0.
  for (const units of [0.1, 0.2])
    for (const count of [ada, bob]) openPlace(count, `place of ${units}`, units);
  for (const units of [0.1, 0.2]) {
    for (const count of [ada, bob]) endPlace(count, `place of ${units}`);
    counts.put("ada", ada);
    counts.put("bob", bob);
    expect(counts.size).toBe(units === 0.1 ? 2 : 1);
  }
  counts.forgetOver(5 * SECOND);
  expect(counts.size).toBe(0);
});

it("keeps all of a count that takes the place of another", () => {
  const { counts, ask } = openFullCounts(10);
  ask("ada", 0);
  const limit = { ...LIMIT, size: 7, microsecondsPerUnit: 3, countsForMs: SECOND, groupMs: 1 };
  const count = pauseCount(charge(emptyCount(limit, 5), limit, 2), SECOND);
  count.used = 1.5;
  counts.put("ada", count);
  expect(counts.get("ada")).toMatchObject(count);
});

it("forgets the right one of two when a caller is called what the key of the other is", () => {
  const { counts, ask } = openFullCounts(10);
  counts.frameKeys({ before: "app:", behind: "" });
  ask("app:ada", 0, 50);
  ask("ada", 0, 1);
  counts.forgetOver(5 * SECOND);
  expect(counts.get("ada")).toBeUndefined();
  expect(counts.get("", "ada")?.used).toBe(50);
});

it("puts a few in their place with each request when it gets full, so that none pays for all of them", () => {
  const { counts, ends, ask } = openFullCounts(1000);
  for (let i = 0; i < 2000; i++) ask(`caller ${i % 1000}`, 0);
  ask("new", 0);
  expect(counts.size).toBe(1001);
  for (let i = 0; i < 20; i++) ask(`new ${i}`, 0);
  expect(counts.size).toBe(1000);
  expect([...ends.keys()].filter((key) => key.startsWith("caller"))).toHaveLength(1000);
});

it("finds a count by its caller too where the rest of the key is the same for all, also one from before", () => {
  const { counts, ask } = openFullCounts(10);
  const usedOfAll = {
    "app:calls:ada:1": 1,
    "app:calls:ada:7:1": 2,
    "app:calls:ada:2": 3,
    "app:other:ada:1": 4,
    "app:calls:bob:1": 5,
  };
  const usedByKey = () =>
    Object.fromEntries(Object.keys(usedOfAll).map((key) => [key, counts.get(key)?.used]));
  const usedBy = (caller: string) => counts.get("", caller)?.used;
  for (const [key, units] of Object.entries(usedOfAll)) {
    if (units === 5) counts.frameKeys({ before: "app:calls:", behind: ":1" });
    ask(key, 0, units);
  }
  expect(usedByKey()).toEqual(usedOfAll);
  expect(["ada", "ada:7", "bob"].map(usedBy)).toEqual([1, 2, 5]);
  counts.frameKeys({ before: "app:other:", behind: ":1" });
  expect(usedByKey()).toEqual(usedOfAll);
  expect(["ada", "bob"].map(usedBy)).toEqual([4, undefined]);
  counts.frameKeys({ before: "app:calls:", behind: ":2" });
  expect(usedBy("ada")).toBe(3);
  expect(counts.size).toBe(5);
});
