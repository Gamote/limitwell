import { expect, it } from "vitest";
import type { StoreLimit } from "../stores/store.js";
import { createRandom } from "../stores/suite/random.js";
import { countsUntil } from "./charge-list.js";
import {
  addCharge,
  type Charges,
  chargedUnits,
  lastEnd,
  listCharges,
  moveCharges,
  NO_CHARGES,
  removeCharge,
  waitForChargesMs,
} from "./charges.js";
import { msFor, unitsIn } from "./level.js";

const PERIOD_MS = 1000;

interface Group {
  readonly end: number;
  units: number;
}

/** The same as a plain list of groups, worked out anew for each question. */
class PlainCharges {
  groups: Group[] = [];

  add(units: number, end: number): void {
    const known = this.groups.find((group) => group.end === end);
    if (known === undefined) this.groups.push({ end, units });
    else known.units += units;
    this.groups.sort((a, b) => a.end - b.end);
  }

  remove(units: number, end: number): void {
    for (const group of this.groups) if (group.end === end) group.units -= units;
    this.groups = this.groups.filter((group) => group.units > 0);
  }

  moveTo(now: number, latest: number): void {
    const counting = this.groups.filter(({ end }) => end > now);
    this.groups = [];
    for (const { end, units } of counting) this.add(units, Math.min(end, latest));
  }

  waitForUnitsMs(units: number, now: number): number {
    if (units <= 0) return 0;
    const enough = this.groups.find((_, at) => sum(this.groups.slice(0, at + 1)) >= units);
    return ((enough ?? this.groups.at(-1))?.end ?? now) - now;
  }

  usedAtPace(now: number, microsecondsPerUnit: number): number {
    const drained = this.groups.map(({ end }, at) => {
      const chargedAt = Math.min(now, end - PERIOD_MS);
      return chargedAt + msFor(sum(this.groups.slice(at)), microsecondsPerUnit);
    });
    return unitsIn(Math.max(now, ...drained) - now, microsecondsPerUnit);
  }
}

function sum(groups: readonly Group[]): number {
  return groups.reduce((total, { units }) => total + units, 0);
}

function expectSame(charges: Charges, plain: PlainCharges, now: number): void {
  const { groups } = plain;
  expect(chargedUnits(charges)).toBe(sum(groups));
  expect(lastEnd(charges)).toBe(groups.at(-1)?.end);
  const list = listCharges(charges);
  expect(list.frees(now)).toEqual(groups.map(({ end, units }) => [end - now, units]));
  for (const units of [0, 0.5, sum(groups) / 2, sum(groups), sum(groups) + 1])
    expect(waitForChargesMs(charges, units, now)).toBe(plain.waitForUnitsMs(units, now));
  expect(list.usedAtPace(now, PERIOD_MS, 7000)).toBe(plain.usedAtPace(now, 7000));
}

// Units are quarters, so that sums are exact in whatever order they are added up.
it.each([
  { what: "one unit each", groupMs: 1, most: 1, parts: 1 },
  { what: "some units", groupMs: 1, most: 5, parts: 1 },
  { what: "some units and a part", groupMs: 1, most: 5, parts: 4 },
  { what: "a part of a unit", groupMs: 1, most: 1, parts: 4 },
  { what: "groups of requests", groupMs: 25, most: 1, parts: 1 },
])("says the same as a plain list of its groups: $what", ({ groupMs, most, parts }) => {
  const random = createRandom(groupMs * 100 + most * 10 + parts);
  const limit = { countsForMs: PERIOD_MS, groupMs } as StoreLimit;
  let now = 1_700_000_000_000;
  for (let caller = 0; caller < 400; caller++) {
    // Some come in a rush, in which hardly any time passes, and others now and then.
    const longestGapMs = caller % 2 === 0 ? 10 : 600;
    const ends: number[] = [];
    const plain = new PlainCharges();
    let charges: Charges = NO_CHARGES;
    for (let i = random(caller % 3 === 0 ? 100 : 5); i >= 0; i--) {
      // Now and then the clock goes back, or it is the very moment in which a charge stops counting.
      now += random(20) === 0 ? -random(PERIOD_MS) : random(longestGapMs);
      if (random(20) === 0) now = plain.groups[0]?.end ?? now;
      charges = moveCharges(charges, now, limit);
      plain.moveTo(now, countsUntil(now, limit));
      expectSame(charges, plain, now);
      const units = (1 + random(most * parts)) / parts;
      const group = plain.groups[random(Math.max(1, plain.groups.length))];
      // A real cost was lower, also of a charge that has stopped counting.
      const lower = random(4) === 0 ? (group?.end ?? ends[random(ends.length)]) : undefined;
      if (lower !== undefined) {
        const less = random(2) === 0 ? units : (group?.units ?? units);
        charges = removeCharge(charges, less, lower);
        plain.remove(less, lower);
      } else {
        // Or higher, which adds to an earlier charge.
        const isHigher = random(8) === 0 && group !== undefined;
        const end = isHigher ? group.end - random(3) : countsUntil(now, limit);
        charges = addCharge(charges, units, end);
        plain.add(units, end);
        ends.push(end);
      }
      expectSame(charges, plain, now);
    }
  }
});
