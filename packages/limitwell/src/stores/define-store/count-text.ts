import type { Block } from "../../counting/block.js";
import { addCharge, type Charges, listCharges, NO_CHARGES } from "../../counting/charges.js";
import { type Count, emptyCount } from "../../counting/count.js";
import type { Period } from "../../counting/period.js";
import { onlyOwn } from "../../platform/plain-object.js";
import type { StoreLimit } from "../store.js";

/** A check that was admitted and can arrive again, as the count of each of its limits remembers it. */
export interface RememberedCheck {
  readonly process: string;
  readonly number: number;
  readonly at: number;
  /** Of its charge, and empty when it wasn't charged here. */
  readonly mark: string;
}

/** A count as a database keeps it, with what is needed where nobody may be left to end a place, or a call comes twice. */
export interface StoredCount {
  readonly count: Count | undefined;
  /** When each open place ends unless it is renewed. */
  readonly placeEnds: ReadonlyMap<string, number>;
  readonly checks: readonly RememberedCheck[];
}

const NOTHING_STORED: StoredCount = { count: undefined, placeEnds: new Map(), checks: [] };

/** What stands in the text, as JSON. A field without anything in it is left out. */
interface CountText {
  readonly at: number;
  readonly used: number;
  readonly microsecondsPerUnit: number;
  /** When the first group of charges ends and its units, and for each other group how much later it ends, and its units. */
  readonly charges?: readonly number[];
  readonly pausedUntil?: number;
  /** Its name, its units and its end. */
  readonly places?: readonly (readonly [string, number, number])[];
  readonly period?: Period;
  readonly block?: Block;
  /** The process, the number, the time and the mark. */
  readonly checks?: readonly (readonly [string, number, number, string])[];
}

export function writeCount({ count, placeEnds, checks }: StoredCount): string {
  if (count === undefined) return "";
  const { at, used, microsecondsPerUnit, charges, extras } = count;
  const text: { -readonly [Name in keyof CountText]?: CountText[Name] | undefined } = {
    at,
    used,
    microsecondsPerUnit,
    charges: charges === undefined || charges === NO_CHARGES ? undefined : writeCharges(charges),
    pausedUntil: extras?.pausedUntil,
    places: extras?.places && writePlaces(extras.places, placeEnds),
    period: extras?.period,
    block: extras?.block,
    checks: checks.length === 0 ? undefined : checks.map(writeCheck),
  };
  return JSON.stringify(text);
}

/** Throws when this is no count. */
export function readCount(text: string, limit: StoreLimit): StoredCount {
  if (text === "") return NOTHING_STORED;
  const stored = onlyOwn<Partial<CountText>>(JSON.parse(text));
  const { at, used, microsecondsPerUnit, charges, pausedUntil, period, block } = stored;
  const { places = [], checks = [] } = stored;
  const units = new Map(places.map(([name, taken]) => [name, readNumber(taken)]));
  const count = emptyCount(limit, readNumber(at));
  count.used = readNumber(used);
  count.microsecondsPerUnit = readNumber(microsecondsPerUnit);
  if (charges !== undefined) count.charges = readCharges(charges);
  if ((pausedUntil ?? period ?? block) !== undefined || units.size > 0)
    count.extras = {
      pausedUntil: pausedUntil === undefined ? undefined : readNumber(pausedUntil),
      places: units.size === 0 ? undefined : units,
      openUnits: [...units.values()].reduce((sum, taken) => sum + taken, 0),
      period: period === undefined ? undefined : readPeriod(period),
      block: block === undefined ? undefined : readBlock(block),
    };
  return {
    count,
    placeEnds: new Map(places.map(([name, , end]) => [name, readNumber(end)])),
    checks: checks.map(readCheck),
  };
}

function writeCharges(charges: Charges): number[] {
  let last = 0;
  return listCharges(charges)
    .frees(0)
    .flatMap(([end, units]) => {
      const later = end - last;
      last = end;
      return [later, units];
    });
}

function readCharges(text: readonly number[]): Charges {
  let charges: Charges = NO_CHARGES;
  let end = 0;
  for (let i = 0; i < text.length; i += 2) {
    end += readNumber(text[i]);
    charges = addCharge(charges, readNumber(text[i + 1]), end);
  }
  return charges;
}

function writePlaces(
  places: ReadonlyMap<string, number>,
  ends: ReadonlyMap<string, number>,
): CountText["places"] {
  return Array.from(places, ([name, units]) => [name, units, ends.get(name) ?? 0] as const);
}

function writeCheck({ process, number, at, mark }: RememberedCheck) {
  return [process, number, at, mark] as const;
}

function readCheck([process, number, at, mark]: ReturnType<typeof writeCheck>): RememberedCheck {
  return { process, number: readNumber(number), at: readNumber(at), mark };
}

function readPeriod({ endsAt, lengthMs, since, used }: Period): Period {
  return {
    endsAt: readNumber(endsAt),
    lengthMs: readNumber(lengthMs),
    since: readNumber(since),
    used: readNumber(used),
  };
}

function readBlock({ until, times, forgetAt }: Block): Block {
  return {
    until: readNumber(until),
    times: readNumber(times),
    forgetAt: readNumber(forgetAt),
  };
}

function readNumber(value: unknown): number {
  if (typeof value === "number") return value;
  throw new TypeError("This is no number");
}
