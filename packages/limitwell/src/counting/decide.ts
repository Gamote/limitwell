import { hasPlaces, LimitKind } from "../limits/limit.js";
import type {
  StoreAnswer,
  StoreCheck,
  StoreFinish,
  StoreLimit,
  StoreLimitAnswer,
  StorePart,
  StorePause,
  StoreRenew,
  StoreReset,
} from "../stores/store.js";
import { correctCharge } from "./correct-charge.js";
import {
  beginsBlock,
  type Count,
  charge,
  chargeInPlace,
  clearCount,
  countFailure,
  countForCorrection,
  countNow,
  describeCount,
  emptyCount,
  endPlace,
  hasRoom,
  isPlain,
  isUsed,
  keepOut,
  newMark,
  openPlace,
  pauseCount,
  setPeriod,
  waitForRoom,
} from "./count.js";
import { readMark, writeMark } from "./mark.js";
import { correctPeriod } from "./period.js";

/**
 * The counts of one limit, wherever they are kept, by the key of each caller. Where there is a `foundBy`, it is the caller,
 * and it holds in place of the key: for a rate that is the same for everybody nobody puts the whole key together.
 */
export interface Counts {
  get(key: string, foundBy?: string): Count | undefined;
  /** Keeps what has changed. Most often `count` is the object that `get` gave, changed where it stands. */
  put(key: string, count: Count, foundBy?: string): void;
  /** Called in place of `put` when a request changes nothing, so that a store can use each request to forget a few old counts. */
  forgetOver(now: number): void;
}

/** Where a store keeps the counts of a limit. */
export type FindCounts = (limit: StoreLimit) => Counts;

/** A limit that a request is about. */
export interface AskedAt {
  readonly limit: StoreLimit;
  readonly foundBy?: string | undefined;
}

/** What one request asks. */
export interface Question {
  /** Whose work it is. Read only where a place opens, since some make up the name of their process when it is read first. */
  readonly from: Pick<StoreCheck, "process">;
  readonly number: number;
  readonly asked: readonly AskedAt[];
  /** Without them nothing of it can be corrected later. */
  readonly marks: boolean;
}

/** For a rate, where no place opens and so nobody reads who asks. */
const NOBODY: Pick<Question, "from" | "number"> = { from: { process: "" }, number: 0 };

/** Decides all limits of one request together. Plain loops, since every request comes by here. */
export function decideCheck(find: FindCounts, question: Question, now: number): StoreAnswer {
  const all: SeenAt[] = [];
  let admitted = true;
  let allHaveRoom = true;
  for (const { limit, foundBy } of question.asked) {
    const seen = seeCount(find(limit), limit, foundBy, now);
    all.push(seen);
    if (seen.waitMs === 0) continue;
    allHaveRoom = false;
    if (limit.enforced) admitted = false;
  }
  const answers: StoreLimitAnswer[] = [];
  for (const seen of all) {
    const { limit } = seen;
    // One that only watches counts what would have passed if it decided too: requests for which every limit has room.
    if (admitted && (limit.enforced || allHaveRoom)) {
      const count = countRequest(seen, question, now);
      const mark = question.marks ? newMark(count, limit) : "";
      answers.push(describeCount(count, limit, 0, true, mark));
    } else answers.push(leaveOut(seen, now));
  }
  return { admitted, limits: answers };
}

/**
 * The same for one rate, perhaps with a block, where nothing is ever corrected. Most requests ask only that, and
 * a list of one would cost them more. The key in `limit` is nobody's: the count is that of `foundBy`.
 */
export function decideRate(
  counts: Counts,
  limit: StoreLimit,
  foundBy: string,
  now: number,
): StoreLimitAnswer {
  const seen = seeCount(counts, limit, foundBy, now);
  if (seen.waitMs !== 0) return leaveOut(seen, now);
  return describeCount(countRequest(seen, NOBODY, now), limit, 0, true);
}

/** Ends places and corrects charges. Answers the marks for the next correction. */
export function decideFinish(
  find: FindCounts,
  { process, check, parts }: Pick<StoreFinish, "process" | "check" | "parts">,
  now: number,
): readonly string[] {
  const place = placeName(process, check);
  return parts.map((part) => {
    const { limit, mark, cost } = part;
    const counts = find(limit);
    if (!hasPlaces(limit.kind)) return correct(counts, part, now);
    const ended = endPlace(countNow(counts.get(limit.key), limit, now), place);
    if (ended === undefined) return mark;
    const failed = limit.kind === LimitKind.FAILURES && cost > 0;
    counts.put(limit.key, failed ? countFailure(ended, limit, cost) : ended);
    return mark;
  });
}

/** Answers which places were gone, by their position. */
export function decideRenew(
  find: FindCounts,
  { process, places }: Pick<StoreRenew, "process" | "places">,
  now: number,
): readonly number[] {
  const lost: number[] = [];
  for (const [position, { check, limit, putBack }] of places.entries()) {
    const counts = find(limit);
    const count = countNow(counts.get(limit.key), limit, now);
    const place = placeName(process, check);
    if (count.extras?.places?.has(place)) continue;
    lost.push(position);
    if (putBack) counts.put(limit.key, openPlace(count, place, limit.units));
  }
  return lost;
}

/** Lets nothing pass for a while. */
export function decidePause(
  find: FindCounts,
  { limit, ms }: Pick<StorePause, "limit" | "ms">,
  now: number,
): void {
  const counts = find(limit);
  counts.put(limit.key, pauseCount(countNow(counts.get(limit.key), limit, now), ms));
}

/** Says what a check would answer. Keeps only what a clock that was set back has moved. */
export function decideInspect(
  find: FindCounts,
  limits: readonly StoreLimit[],
  now: number,
): readonly StoreLimitAnswer[] {
  return limits.map((limit) => {
    const counts = find(limit);
    const stored = counts.get(limit.key);
    const count = countNow(stored, limit, now);
    // A quota ends by the calendar, so nothing of it moves.
    if (limit.kind !== LimitKind.QUOTA && isFromLater(stored, now)) counts.put(limit.key, count);
    return describeCount(count, limit, waitForRoom(count, limit), false);
  });
}

/** Forgets what is used, and leaves open work alone. Answers whether there was something. */
export function decideReset(
  find: FindCounts,
  { limits }: Pick<StoreReset, "limits">,
  now: number,
): boolean {
  const found = limits.map((limit) => {
    const counts = find(limit);
    return { limit, counts, count: countNow(counts.get(limit.key), limit, now) };
  });
  // Also where nothing is used: a pause that is over is still there for a request of fewer units.
  for (const { limit, counts, count } of found) counts.put(limit.key, clearCount(count, limit));
  return found.some(({ count }) => isUsed(count));
}

/** What the work of a check is called at each limit that counts what is open. */
export function placeName(process: string, check: number): string {
  return `${process}.${check}`;
}

/** What a request finds at one limit. */
interface SeenAt extends AskedAt {
  readonly counts: Counts;
  readonly stored: Count | undefined;
  /** A copy of `stored` as it is now. Absent for a plain rate with room, which is counted in `stored` itself. */
  readonly count: Count | undefined;
  readonly waitMs: StoreLimitAnswer["waitMs"];
}

function seeCount(
  counts: Counts,
  limit: StoreLimit,
  foundBy: string | undefined,
  now: number,
): SeenAt {
  const stored = counts.get(limit.key, foundBy);
  if (hasPlainRoom(stored, limit, now))
    return { counts, limit, foundBy, stored, count: undefined, waitMs: 0 };
  const count = countNow(stored, limit, now);
  return { counts, limit, foundBy, stored, count, waitMs: waitForRoom(count, limit) };
}

/** Is it a rate with room, and nothing about its count that needs a closer look? */
function hasPlainRoom(stored: Count | undefined, limit: StoreLimit, now: number): boolean {
  if (limit.kind !== LimitKind.RATE || limit.units > limit.size) return false;
  return stored === undefined || (isPlain(stored, now) && hasRoom(stored, limit, now));
}

/** Counts a request that has room, here and at all its other limits. */
function countRequest(
  seen: SeenAt,
  { from, number }: Pick<Question, "from" | "number">,
  now: number,
): Count {
  const { counts, limit, foundBy, count } = seen;
  if (count === undefined) return countPlain(seen, now);
  const taken = hasPlaces(limit.kind)
    ? openPlace(count, placeName(from.process, number), limit.units)
    : charge(count, limit, limit.units);
  counts.put(limit.key, taken, foundBy);
  return taken;
}

/** Counts it where the count stands, since a copy for every request costs more than all the rest. */
function countPlain({ counts, limit, foundBy, stored }: SeenAt, now: number): Count {
  const count = stored ?? emptyCount(limit, now);
  chargeInPlace(count, limit, now);
  counts.put(limit.key, count, foundBy);
  return count;
}

/** What there is to say about a request that isn't counted, since it has no room here or at another limit. */
function leaveOut(seen: SeenAt, now: number): StoreLimitAnswer {
  const { counts, limit, foundBy, stored, waitMs } = seen;
  const count = seen.count ?? countNow(stored, limit, now);
  if (beginsBlock(count, limit, waitMs)) {
    const blocked = keepOut(count, limit);
    counts.put(limit.key, blocked, foundBy);
    return describeCount(blocked, limit, waitForRoom(blocked, limit), false);
  }
  if (isFromLater(stored, now)) counts.put(limit.key, count, foundBy);
  else counts.forgetOver(now);
  return describeCount(count, limit, waitMs, false);
}

/** The clock was set back. Then the count has to go on from now, or whoever asks next finds all of its time again. */
function isFromLater(stored: Count | undefined, now: number): boolean {
  return stored !== undefined && stored.at > now;
}

function correct(counts: Counts, part: StorePart, now: number): string {
  const { limit, mark, cost } = part;
  if (cost === limit.units) return mark;
  if (limit.kind === LimitKind.QUOTA) return correctQuota(counts, part, now);
  const count = countForCorrection(counts.get(limit.key), limit, now);
  const corrected = correctCharge(count, limit, readMark(mark), cost - limit.units);
  counts.put(limit.key, corrected.count);
  return writeMark(corrected.mark);
}

function correctQuota(counts: Counts, part: StorePart, now: number): string {
  const { limit, mark, cost } = part;
  const stored = counts.get(limit.key);
  const corrected = correctPeriod(stored?.extras?.period, limit, mark, cost - limit.units, now);
  if (corrected === undefined) return mark;
  counts.put(limit.key, setPeriod(countNow(stored, limit, now), corrected.period));
  return corrected.mark;
}
