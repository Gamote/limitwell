import { expect, it } from "vitest";
import type { StoreLimit } from "../stores/store.js";
import { exactRate, rateAtPace } from "../stores/suite/limits.js";
import { createRandom } from "../stores/suite/random.js";
import {
  type Count,
  charge,
  chargeInPlace,
  countNow,
  describeCount,
  emptyCount,
  hasRoom,
  isPlain,
  newMark,
  waitForRoom,
} from "./count.js";

const PERIOD_MS = 1000;

function chargeCopy(stored: Count | undefined, limit: StoreLimit, now: number): Count | undefined {
  const count = countNow(stored, limit, now);
  return waitForRoom(count, limit) === 0 ? charge(count, limit, limit.units) : undefined;
}

it.each([
  ["counted exactly", exactRate],
  ["at a pace", rateAtPace],
])("a request %s counts the same where its count stands as in a copy", (_, limitOf) => {
  const seen = { letIn: 0, refused: 0 };
  for (let seed = 1; seed <= 200; seed++) {
    const random = createRandom(seed);
    let copied: Count | undefined;
    let inPlace: Count | undefined;
    let now = 1_000_000;
    for (let i = 0; i < 60; i++) {
      now += random(PERIOD_MS / 3);
      // A caller can get another size from one request to the next, such as with another plan.
      const limit = limitOf(8 + random(4), PERIOD_MS, { units: 1 + random(4) });
      const expected = chargeCopy(copied, limit, now);
      inPlace ??= emptyCount(limit, now);
      expect(isPlain(inPlace, now)).toBe(true);
      expect(hasRoom(inPlace, limit, now), `seed ${seed}, request ${i}`).toBe(
        expected !== undefined,
      );
      seen[expected === undefined ? "refused" : "letIn"]++;
      if (expected === undefined) continue;
      copied = expected;
      chargeInPlace(inPlace, limit, now);
      const say = (count: Count) => [describeCount(count, limit, 0, true), newMark(count, limit)];
      expect(say(inPlace), `seed ${seed}, request ${i}`).toEqual(say(copied));
    }
  }
  expect(Math.min(seen.letIn, seen.refused)).toBeGreaterThan(1000);
});
