import { addCharge, type Charges, listCharges, NO_CHARGES } from "../../counting/charges.js";
import { type Count, emptyCount } from "../../counting/count.js";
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

/**
 * What stands in the text, as JSON. A database writes all of it again with every request, so names are one letter, and what
 * has nothing in it is left out.
 */
interface CountText {
  /** The moment of the count. */
  readonly t: number;
  /** What drains. Without it nothing does, and the pace is that of the limit. */
  readonly l?: readonly [used: number, microsecondsPerUnit: number];
  /** How much later than `t` the first group of charges ends, and its units. For each other, how much later than the last. */
  readonly c?: readonly number[];
  /** Until when it is paused. */
  readonly s?: ShortNumber;
  /** The name of each open place, its units and its end. */
  readonly p?: readonly (readonly [string, number, ShortNumber])[];
  readonly q?: readonly [endsAt: ShortNumber, lengthMs: number, since: ShortNumber, used: number];
  readonly b?: readonly [until: ShortNumber, times: number, forgetAt: ShortNumber];
  /** The process and the number of each remembered check, its time, and the numbers in its mark. */
  readonly k?: readonly (readonly [string, number, ShortNumber, ...ShortNumber[]])[];
}

/** By how much it is more than `t`, which is short for a time. In a list of its own, it is the number itself. */
type ShortNumber = number | readonly [number];

export function writeCount({ count, placeEnds, checks }: StoredCount): string {
  if (count === undefined) return "";
  const { at, used, microsecondsPerUnit, charges, extras } = count;
  const [pausedUntil, places] = [extras?.pausedUntil, extras?.places];
  const [period, block] = [extras?.period, extras?.block];
  const short = (value: number) => shorten(value, at);
  const text: { -readonly [Name in keyof CountText]?: CountText[Name] | undefined } = {
    t: at,
    l: used === 0 && pausedUntil === undefined ? undefined : [used, microsecondsPerUnit],
    c: charges === undefined || charges === NO_CHARGES ? undefined : writeCharges(charges, at),
    s: pausedUntil === undefined ? undefined : short(pausedUntil),
    p:
      places &&
      Array.from(places, ([name, units]) => [name, units, short(placeEnds.get(name) ?? 0)]),
    q: period && [short(period.endsAt), period.lengthMs, short(period.since), period.used],
    b: block && [short(block.until), block.times, short(block.forgetAt)],
    k:
      checks.length === 0
        ? undefined
        : checks.map((check) => [
            check.process,
            check.number,
            short(check.at),
            ...marked(check).map(short),
          ]),
  };
  return JSON.stringify(text);
}

/** Throws when this is no count. */
export function readCount(text: string, limit: StoreLimit): StoredCount {
  if (text === "") return NOTHING_STORED;
  const stored = onlyOwn<Partial<CountText>>(JSON.parse(text));
  const { l, c, s, p = [], q, b, k = [] } = stored;
  const at = readNumber(stored.t);
  const long = (value: ShortNumber) => lengthen(value, at);
  const units = new Map(p.map(([name, taken]) => [name, readNumber(taken)]));
  const count = emptyCount(limit, at);
  if (l !== undefined) {
    count.used = readNumber(l[0]);
    count.microsecondsPerUnit = readNumber(l[1]);
  }
  if (c !== undefined) count.charges = readCharges(c, at);
  if ((s ?? q ?? b) !== undefined || units.size > 0)
    count.extras = {
      pausedUntil: s === undefined ? undefined : long(s),
      places: units.size === 0 ? undefined : units,
      openUnits: [...units.values()].reduce((sum, taken) => sum + taken, 0),
      period: q && {
        endsAt: long(q[0]),
        lengthMs: readNumber(q[1]),
        since: long(q[2]),
        used: readNumber(q[3]),
      },
      block: b && { until: long(b[0]), times: readNumber(b[1]), forgetAt: long(b[2]) },
    };
  return {
    count,
    placeEnds: new Map(p.map(([name, , end]) => [name, long(end)])),
    checks: k.map(([process, number, when, ...mark]) => ({
      process,
      number: readNumber(number),
      at: long(when),
      mark: mark.map(long).join(":"),
    })),
  };
}

/** The numbers in a mark, which has colons between them. */
function marked({ mark }: RememberedCheck): number[] {
  return mark === "" ? [] : mark.split(":").map(Number);
}

/** Reading it gives exactly the same number again. */
function shorten(value: number, at: number): ShortNumber {
  const more = value - at;
  return Math.abs(more) < value && at + more === value ? more : [value];
}

function lengthen(value: ShortNumber, at: number): number {
  return typeof value === "number" ? at + value : readNumber(value[0]);
}

function writeCharges(charges: Charges, at: number): number[] {
  let last = Math.floor(at);
  return listCharges(charges)
    .frees(0)
    .flatMap(([end, units]) => {
      const later = end - last;
      last = end;
      return [later, units];
    });
}

function readCharges(text: readonly number[], at: number): Charges {
  let charges: Charges = NO_CHARGES;
  let end = Math.floor(at);
  for (let i = 0; i < text.length; i += 2) {
    end += readNumber(text[i]);
    charges = addCharge(charges, readNumber(text[i + 1]), end);
  }
  return charges;
}

function readNumber(value: unknown): number {
  if (typeof value === "number") return value;
  throw new TypeError("This is no number");
}
