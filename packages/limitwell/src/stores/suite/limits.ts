import { LimitKind } from "../../limits/limit.js";
import type { StoreLimit } from "../store.js";
import { DAY_MS } from "./time.js";

export interface LimitChanges {
  /** Which count of the test this is. Default: one for each function below. */
  readonly key?: string;
  readonly name?: string;
  readonly units?: number;
  /** How much a pace holds at one moment. Default: as much as in a period. */
  readonly burst?: number;
  readonly enforced?: boolean;
  readonly groupMs?: number;
  readonly tellFrees?: boolean;
  readonly block?: NonNullable<StoreLimit["block"]>;
}

/** So much in any one period, wherever it begins: `countsForMs` is the period. */
export function exactRate(size: number, periodMs: number, changes: LimitChanges = {}): StoreLimit {
  return makeLimit(LimitKind.RATE, "exact-rate", size, periodMs, true, changes);
}

/** What is used drains evenly. */
export function rateAtPace(size: number, periodMs: number, changes: LimitChanges = {}): StoreLimit {
  return makeLimit(LimitKind.RATE, "rate-at-pace", size, periodMs, false, changes);
}

export function openWork(size: number, changes: LimitChanges = {}): StoreLimit {
  return makeLimit(LimitKind.CONCURRENCY, "open-work", size, 0, false, changes);
}

export function exactFailures(
  size: number,
  periodMs: number,
  changes: LimitChanges = {},
): StoreLimit {
  return makeLimit(LimitKind.FAILURES, "exact-failures", size, periodMs, true, changes);
}

export function failuresAtPace(
  size: number,
  periodMs: number,
  changes: LimitChanges = {},
): StoreLimit {
  return makeLimit(LimitKind.FAILURES, "failures-at-pace", size, periodMs, false, changes);
}

/** So much until a moment on the clock of the store. The periods before and after are a day long. */
export function quotaUntil(endsAt: number, size: number, changes: LimitChanges = {}): StoreLimit {
  const limit = makeLimit(LimitKind.QUOTA, "quota", size, 0, false, changes);
  return { ...limit, periods: [endsAt - 2 * DAY_MS, endsAt - DAY_MS, endsAt, endsAt + DAY_MS] };
}

/** 2100-01-01. */
export const FAR_AWAY = 4_102_444_800_000;

/** So much in a period that every clock is in, for tests in which none ends. */
export function longQuota(size: number, changes: LimitChanges = {}): StoreLimit {
  return { ...quotaUntil(FAR_AWAY, size, changes), periods: [0, 1, FAR_AWAY, FAR_AWAY + DAY_MS] };
}

/** A limit with the words that a message begins with. */
export interface NamedLimit {
  readonly what: string;
  readonly limit: StoreLimit;
}

/** Both ways to count over time. */
export function bothRates(size: number, periodMs: number, changes?: LimitChanges): NamedLimit[] {
  return [
    { what: "a rate that counts exactly", limit: exactRate(size, periodMs, changes) },
    { what: "a rate at a pace", limit: rateAtPace(size, periodMs, changes) },
  ];
}

/** What only counts, and never holds a place. The period is that of the rates. */
export function everyKindWithoutPlaces(
  size: number,
  periodMs: number,
  changes?: LimitChanges,
): NamedLimit[] {
  return [
    ...bothRates(size, periodMs, changes),
    { what: "a quota", limit: longQuota(size, changes) },
  ];
}

export function bothFailures(size: number, periodMs: number, changes?: LimitChanges): NamedLimit[] {
  return [
    { what: "failures that count exactly", limit: exactFailures(size, periodMs, changes) },
    { what: "failures at a pace", limit: failuresAtPace(size, periodMs, changes) },
  ];
}

export function everyCountOverTime(
  size: number,
  periodMs: number,
  changes?: LimitChanges,
): NamedLimit[] {
  return [...bothRates(size, periodMs, changes), ...bothFailures(size, periodMs, changes)];
}

/** The limits at which work holds a place until it ends. */
export function everyKindWithPlaces(
  size: number,
  periodMs: number,
  changes?: LimitChanges,
): NamedLimit[] {
  return [
    ...bothFailures(size, periodMs, changes),
    { what: "open work", limit: openWork(size, changes) },
  ];
}

export function everyKind(size: number, periodMs: number, changes?: LimitChanges): NamedLimit[] {
  return [
    ...everyKindWithoutPlaces(size, periodMs, changes),
    ...everyKindWithPlaces(size, periodMs, changes),
  ];
}

export function millisecondsPerUnit(limit: StoreLimit): number {
  return limit.microsecondsPerUnit / 1000;
}

function makeLimit(
  kind: LimitKind,
  usualKey: string,
  size: number,
  periodMs: number,
  exactly: boolean,
  changes: LimitChanges,
): StoreLimit {
  const { key = usualKey, burst = size, units = 1, enforced = true, tellFrees = false } = changes;
  return {
    kind,
    limiter: "suite",
    name: changes.name ?? key,
    key,
    units,
    size: burst,
    microsecondsPerUnit: (periodMs * 1000) / Math.max(1, size),
    countsForMs: exactly ? periodMs : 0,
    groupMs: exactly ? (changes.groupMs ?? 1) : 0,
    tellFrees,
    enforced,
    periods: undefined,
    block: changes.block,
  };
}
