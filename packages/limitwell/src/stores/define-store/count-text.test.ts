import { expect, it } from "vitest";
import { addCharge, listCharges, NO_CHARGES } from "../../counting/charges.ts";
import { emptyCount } from "../../counting/count.ts";
import { exactRate } from "../suite/limits.ts";
import { readCount, type StoredCount, writeCount } from "./count-text.ts";

/** Charges hide their numbers from `toEqual`. */
function show({ count, ...others }: StoredCount) {
  return {
    ...others,
    count: { ...count, charges: listCharges(count?.charges ?? NO_CHARGES).frees(0) },
  };
}

it.each([
  { what: "whole milliseconds", at: 1_800_000_000_000, end: 1_800_000_060_000 },
  { what: "a clock with fractions", at: 1_800_000_000_000.372, end: 1_800_000_060_000.911 },
  { what: "a clock that begins at 0", at: 0.2, end: 0.9 },
  { what: "an end at the moment of the count", at: 1_800_000_000_000, end: 1_800_000_000_000 },
  { what: "an end before it", at: 1_800_000_000_000, end: 1_799_999_999_000 },
])("a saved count reads back as exactly the same: $what", ({ at, end }) => {
  const limit = exactRate(5, 60_000);
  const count = emptyCount(limit, at);
  const [first, second] = [Math.ceil(end), Math.ceil(end) + 7];
  count.charges = addCharge(addCharge(NO_CHARGES, 2, first), 1, second);
  count.extras = {
    pausedUntil: end,
    places: new Map([["one.1", 0.5]]),
    openUnits: 0.5,
    period: { endsAt: end, lengthMs: 60_000, since: at, used: 2 },
    block: { until: end, times: 1, forgetAt: end },
  };
  const checks = [{ process: "one", number: 1, at, mark: `${end}:0.5:0:2` }];
  const stored = { count, placeEnds: new Map([["one.1", end]]), checks };
  expect(show(readCount(writeCount(stored), limit))).toEqual(show(stored));
});
