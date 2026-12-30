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

/** What is saved for one caller at one limit. Many calls may change it in one step, so none of them copies all of it. */
class Row implements Counts {
  readonly key: string;
  readonly limit: StoreLimit;
  readonly wasThere: boolean;
  readonly placeEnds: Map<string, number>;
  /** By their name. */
  readonly checks: Map<string, RememberedCheck>;
  isChanged = false;
  #count: Count | undefined;

  constructor(key: string, limit: StoreLimit, wasThere: boolean, stored: StoredCount) {
    this.key = key;
    this.limit = limit;
    this.wasThere = wasThere;
    this.placeEnds = new Map(stored.placeEnds);
    this.checks = new Map(stored.checks.map((check) => [checkName(check), check]));
    this.#count = stored.count;
  }

  get(): Count | undefined {
    return this.#count;
  }

  put(_key: string, count: Count): void {
    this.#count = count;
    this.isChanged = true;
  }

  /** Nothing, since the database deletes by itself what is over. */
  forgetOver(): void {}
}

/** Goes up when a text says something else, so that old and new processes never read each other's counts. */
const FORMAT = 2;

/** Under which key a store keeps something. */
export function textKey(name: string): string {
  return `${FORMAT}:${name}`;
}

interface NumberedCall {
  readonly process: string;
  readonly number: number;
}

/** Under which the answer of a call is kept that the limiter sends again when it was late. */
export function answerKey(call: NumberedCall): string {
  return textKey(`call:${checkName(call)}`);
}

function checkName({ process, number }: NumberedCall): string {
  return `${process}.${number}`;
}

/**
 * The counts of one step as a database keeps them: each is read once, changed here by one call after the other, and all
 * are written together.
 */
export class StoredCounts {
  readonly #now: number;
  readonly #read: ReadText;
  readonly #mayArrive: (check: RememberedCheck) => boolean;
  /** By the key of their limit. */
  readonly #rows = new Map<string, Row>();
  /** By their key. */
  readonly #answers = new Map<string, ChangedText>();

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

  /** What this call was answered when it came before, as JSON. */
  findAnswer(call: NumberedCall): unknown {
    const key = answerKey(call);
    const text = this.#answers.get(key)?.value ?? this.#read(key);
    return text === "" ? undefined : readSaved(key, () => JSON.parse(text));
  }

  keepAnswer(call: NumberedCall, answer: unknown): void {
    const key = answerKey(call);
    const until = Math.ceil(this.#now + REMEMBER_CALLS_MS);
    this.#answers.set(key, { key, value: JSON.stringify(answer), until });
  }

  /** Lets a place that is open last until then. */
  keepPlaceUntil(limit: StoreLimit, place: string, end: number): void {
    const row = this.find(limit);
    const count = row.get();
    if (!count?.extras?.places?.has(place)) return;
    row.placeEnds.set(place, end);
    // After the clock went back, or whoever comes next would turn the ends of the places back once more.
    row.put(row.key, count.at > this.#now ? countNow(count, limit, this.#now) : count);
  }

  /** What this check was answered here when it was admitted, if the count remembers it. */
  findMark(limit: StoreLimit, check: StoreCheck): string | undefined {
    return this.find(limit).checks.get(checkName(check))?.mark;
  }

  /** Remembers a check that was admitted, with an empty mark where it wasn't charged. */
  remember(limit: StoreLimit, check: StoreCheck, mark: string): void {
    const { process, number } = check;
    const row = this.find(limit);
    row.checks.set(checkName(check), { process, number, at: this.#now, mark });
    row.put(row.key, row.get() ?? emptyCount(limit, this.#now));
  }

  changes(): ChangedText[] {
    const counts = [...this.#rows.values()].flatMap((row) => {
      if (!row.isChanged) return [];
      const text = this.#write(row);
      return text.value === "" && !row.wasThere ? [] : [text];
    });
    return [...counts, ...this.#answers.values()];
  }

  #write(row: Row): ChangedText {
    const { key, limit, placeEnds } = row;
    const checks = [...row.checks.values()].filter(
      (check) => check.at + REMEMBER_CALLS_MS > this.#now && this.#mayArrive(check),
    );
    const left = { count: row.get(), placeEnds, checks };
    // More than a caller can ever use may be charged afterwards, and no database keeps such a time.
    const until = Math.min(Math.ceil(neededUntil(left, limit)), Number.MAX_SAFE_INTEGER);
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
