import { LimitKind, type LimitSettings } from "../limits/limit.js";
import type { StoreLimit } from "../stores/store.js";

/** From this size on, requests that come close together are kept as one, at most about so many in a period. */
const GROUPS_FROM_SIZE = 128;
const GROUPS_IN_A_PERIOD = 120;

/** One limit for one caller. */
export interface CallerAtLimit {
  readonly limiter: string;
  readonly name: string;
  readonly settings: LimitSettings;
  readonly caller: string;
  /** Where the periods of a quota begin for this caller, as its calendar says it. Absent when that is the usual day. */
  readonly beginning?: string | undefined;
}

/** The limit as a store sees it. `burst` is absent when the size itself is the most it holds. */
export function storeLimit(
  { limiter, name, settings, caller, beginning }: CallerAtLimit,
  { size, burst = size }: { readonly size: number; readonly burst?: number | undefined },
  units: number,
  enforced: boolean,
): StoreLimit {
  const { kind, periodMs, pace, wait, calendar, block } = settings;
  // Most limits are rates, and each letter takes memory for every caller, so only the others say their kind. They do so at
  // the end, where a rate has a number: a name in front of it can hold anything, and no key is taken for another.
  const end = kind === LimitKind.RATE ? "" : `:${kind}`;
  const start = `${limiter}:${name}:${caller}`;
  if (kind === LimitKind.CONCURRENCY)
    return {
      kind,
      limiter,
      name,
      key: `${start}${end}`,
      units,
      size,
      microsecondsPerUnit: 0,
      countsForMs: 0,
      groupMs: 0,
      tellFrees: false,
      enforced,
      waitedMs: enforced && wait !== undefined ? 0 : undefined,
      periods: undefined,
      block: undefined,
    };
  if (calendar !== undefined) {
    const ownDay = beginning === undefined ? "" : `@${beginning}`;
    return {
      kind,
      limiter,
      name,
      key: `${start}!${calendar.every}@${calendar.timeZone}${ownDay}${end}`,
      units,
      size,
      microsecondsPerUnit: 0,
      countsForMs: 0,
      groupMs: 0,
      periods: calendar.periodsAt(Date.now(), beginning),
      tellFrees: false,
      enforced,
      waitedMs: undefined,
      block: undefined,
    };
  }
  const microsecondsPerUnit = (periodMs * 1000) / Math.max(1, size);
  const most = size === 0 ? 0 : burst;
  return {
    kind,
    limiter,
    name,
    key: `${start}:${roughSize(most, microsecondsPerUnit)}${pace ? "" : `!${periodMs}`}${end}`,
    units,
    size: most,
    microsecondsPerUnit,
    countsForMs: pace ? 0 : periodMs,
    groupMs: pace ? 0 : groupLength(most, periodMs),
    tellFrees: !pace && kind === LimitKind.RATE && wait !== undefined,
    enforced,
    periods: undefined,
    block: enforced ? block : undefined,
    waitedMs: undefined,
  };
}

/** A limit that is the same for every caller. The key of each stands between the two halves of its `frame`. */
export interface LimitForAll {
  readonly limit: StoreLimit;
  readonly frame: { readonly before: string; readonly behind: string };
}

/** Put together once, so that a request only fills in what is its own. */
export function storeLimitForAll(
  at: Omit<CallerAtLimit, "caller">,
  sizes: { readonly size: number; readonly burst?: number | undefined },
): LimitForAll {
  // No name of a limiter or a limit has a line break.
  const limit = storeLimit({ ...at, caller: "\n" }, sizes, 1, true);
  const [before = "", behind = ""] = limit.key.split("\n");
  return { limit, frame: { before, behind } };
}

/** The limit as one caller has it. */
export function limitFor(
  { limit, frame: { before, behind } }: LimitForAll,
  caller: string,
  units: number,
  enforced: boolean,
): StoreLimit {
  const own = { ...limit, key: before + caller + behind, units, enforced };
  return enforced ? own : onlyWatched(own);
}

/** The same limit when it refuses nobody, and so keeps nobody out and lets nobody wait. */
export function onlyWatched(limit: StoreLimit): StoreLimit {
  return { ...limit, enforced: false, block: undefined, waitedMs: undefined };
}

/** The `groupMs` of a limit that counts exactly. */
export function groupLength(size: number, periodMs: number): number {
  return size < GROUPS_FROM_SIZE ? 1 : Math.ceil(periodMs / GROUPS_IN_A_PERIOD);
}

/**
 * The powers of two below the size and below the milliseconds in which it drains. It is a part of the key, so a
 * small change of a limit goes on with its count, and a large one begins a new one: nothing ever has to be converted.
 */
function roughSize(size: number, microsecondsPerUnit: number): string {
  return `${powerOfTwo(size)}.${powerOfTwo(Math.round((size * microsecondsPerUnit) / 1000))}`;
}

function powerOfTwo(amount: number): number {
  return amount < 1 ? 0 : Math.floor(Math.log2(amount));
}
