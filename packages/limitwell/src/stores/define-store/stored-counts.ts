import {
  type Count,
  charge,
  countNow,
  emptyCount,
  endPlace,
  keptForMs,
} from "../../counting/count.js";
import type { Counts } from "../../counting/decide.js";
import { msFor } from "../../counting/level.js";
import { LimitKind } from "../../limits/limit.js";
import { REMEMBER_CALLS_MS, type StoreCheck, type StoreLimit } from "../store.js";
import { type RememberedCheck, readCount, type StoredCount, writeCount } from "./count-text.js";

/** A text to save under its key. */
export interface ChangedText {
  readonly key: string;
  /** Empty when nothing is left to keep. */
  readonly value: string;
  /** After this moment nobody needs the text any more, in milliseconds since 1970. 0 when nothing is left to keep. */
  readonly until: number;
}

/** Answers an empty text where there is none. */
export type ReadText = (key: string) => string;

/** What is saved for one caller at one limit. */
class Row implements Counts {
  readonly key: string;
  readonly limit: StoreLimit;
  readonly wasThere: boolean;
  stored: StoredCount;
  isChanged = false;

  constructor(key: string, limit: StoreLimit, wasThere: boolean, stored: StoredCount) {
    this.key = key;
    this.limit = limit;
    this.wasThere = wasThere;
    this.stored = stored;
  }

  get(): Count | undefined {
    return this.stored.count;
  }

  put(_key: string, count: Count): void {
    this.change({ count });
  }

  /** Nothing, since the database deletes by itself what is over. */
  forgetOver(): void {}

  change(change: Partial<StoredCount>): void {
    this.stored = { ...this.stored, ...change };
    this.isChanged = true;
  }
}

/** Goes up when a text says something else, so that old and new processes never read each other's counts. */
const FORMAT = 1;

/** Under which key a store keeps something. */
export function textKey(name: string): string {
  return `${FORMAT}:${name}`;
}

/** The counts of one call as a database keeps them: each is read once, changed here, and all are written together. */
export class StoredCounts {
  readonly #now: number;
  readonly #read: ReadText;
  readonly #mayArrive: (check: RememberedCheck) => boolean;
  /** By the key of their limit. */
  readonly #rows = new Map<string, Row>();

  constructor(now: number, read: ReadText, mayArrive: (check: RememberedCheck) => boolean) {
    this.#now = now;
    this.#read = read;
    this.#mayArrive = mayArrive;
  }

  readonly find = (limit: StoreLimit): Row => {
    const known = this.#rows.get(limit.key);
    if (known !== undefined) return known;
    const key = textKey(limit.key);
    const text = this.#read(key);
    const saved = readSaved(key, () => readCount(text, limit));
    const row = new Row(key, limit, text !== "", endLostPlaces(saved, limit, this.#now));
    this.#rows.set(limit.key, row);
    return row;
  };

  /** Lets a place that is open last until then. */
  keepPlaceUntil(limit: StoreLimit, place: string, end: number): void {
    const { count, placeEnds } = this.find(limit).stored;
    if (!count?.extras?.places?.has(place)) return;
    // After the clock went back, or whoever comes next would turn the ends of the places back once more.
    this.find(limit).change({
      count: count.at > this.#now ? countNow(count, limit, this.#now) : count,
      placeEnds: new Map(placeEnds).set(place, end),
    });
  }

  /** What this check was answered here when it was admitted, if the count remembers it. */
  findMark(limit: StoreLimit, { process, number }: StoreCheck): string | undefined {
    const { checks } = this.find(limit).stored;
    return checks.find((known) => known.number === number && known.process === process)?.mark;
  }

  /** Remembers a check that was admitted, with an empty mark where it wasn't charged. */
  remember(limit: StoreLimit, { process, number }: StoreCheck, mark: string): void {
    const { count, checks } = this.find(limit).stored;
    const others = checks.filter((known) => known.number !== number || known.process !== process);
    this.find(limit).change({
      count: count ?? emptyCount(limit, this.#now),
      checks: [...others, { process, number, at: this.#now, mark }],
    });
  }

  changes(): ChangedText[] {
    return [...this.#rows.values()].flatMap((row) => {
      if (!row.isChanged) return [];
      const text = this.#write(row);
      return text.value === "" && !row.wasThere ? [] : [text];
    });
  }

  #write({ key, stored, limit }: Row): ChangedText {
    const checks = stored.checks.filter(
      (check) => check.at + REMEMBER_CALLS_MS > this.#now && this.#mayArrive(check),
    );
    const left = { ...stored, checks };
    const until = Math.ceil(neededUntil(left, limit));
    return until > this.#now
      ? { key, value: writeCount(left), until }
      : { key, value: "", until: 0 };
  }
}

/** Names the key and not the text, which would say in a log what somebody has used. */
export function readSaved<Value>(key: string, read: () => Value): Value {
  try {
    return read();
  } catch {
    throw new Error(
      `The text under the key ${key} can't be read. Either something else has written there, or the text was cut off, such as by a column that is too short`,
    );
  }
}

/**
 * Whoever reads a count first ends the places that nobody has renewed in time. Open work goes, and an attempt is a failure
 * from the moment when its place ended. When the clock went back, every place lasts as long as it did.
 */
function endLostPlaces(stored: StoredCount, limit: StoreLimit, now: number): StoredCount {
  const { count, placeEnds } = stored;
  if (count === undefined || placeEnds.size === 0) return stored;
  const backMs = Math.max(0, count.at - now);
  const ends = Array.from(placeEnds, ([place, end]) => [place, end - backMs] as const);
  const lost = ends.filter(([, end]) => end <= now).sort(([, one], [, other]) => one - other);
  return {
    ...stored,
    count: lost.reduce((left, [place, end]) => endLostPlace(left, limit, place, end), count),
    placeEnds: new Map(ends),
  };
}

function endLostPlace(before: Count, limit: StoreLimit, place: string, end: number): Count {
  const units = before.extras?.places?.get(place) ?? 0;
  const count = countNow(before, limit, end);
  const ended = endPlace(count, place) ?? count;
  return limit.kind === LimitKind.FAILURES ? charge(ended, limit, units) : ended;
}

/** Until when something of it matters: what is used, what can still become a failure, and what can arrive again. */
function neededUntil({ count, placeEnds, checks }: StoredCount, limit: StoreLimit): number {
  if (count === undefined) return 0;
  const { extras } = count;
  const units = count.used + (extras?.openUnits ?? 0);
  const failureMs = limit.countsForMs + limit.groupMs + msFor(units, limit.microsecondsPerUnit);
  let until = count.at + keptForMs(count);
  for (const place of extras?.places?.keys() ?? [])
    until = Math.max(until, (placeEnds.get(place) ?? 0) + failureMs);
  for (const { at } of checks) until = Math.max(until, at + REMEMBER_CALLS_MS);
  return until;
}
