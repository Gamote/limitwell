import type { StoreLimit } from "../stores/store.js";

/** What a quota has counted in one period of the calendar. */
export interface Period {
  readonly endsAt: number;
  readonly lengthMs: number;
  /** When this count began. What was charged before that isn't in it. */
  readonly since: number;
  readonly used: number;
}

/** A count of a period to come that began so much later than now is from a moment when the clock was wrong. */
const CLOCK_WAS_WRONG_MS = 3_600_000;

/** The count as it is now. It goes on to its own end, and then the period begins that the clock is in. */
export function periodNow(stored: Period | undefined, limit: StoreLimit, now: number): Period {
  const period = findPeriod(stored, limit, now);
  if (period !== undefined) return period;
  throw new Error(
    "The clocks of this process and of the store are too far apart to say which period it is",
  );
}

function findPeriod(
  stored: Period | undefined,
  limit: StoreLimit,
  now: number,
): Period | undefined {
  if (stored !== undefined && stored.endsAt > now && !isFromWrongClock(stored, now))
    // When the clock went back, its beginning goes with it, so that a charge of now is one of this count.
    return stored.since > now ? { ...stored, since: now } : stored;
  const borders: readonly number[] = limit.periods ?? [];
  const next = borders.findIndex((border) => border > now);
  const [beganAt, endsAt] = [borders[next - 1], borders[next]];
  if (beganAt === undefined || endsAt === undefined) return undefined;
  return { endsAt, lengthMs: endsAt - beganAt, since: now, used: 0 };
}

function isFromWrongClock({ endsAt, lengthMs, since }: Period, now: number): boolean {
  return endsAt - lengthMs > now && since > now + CLOCK_WAS_WRONG_MS;
}

/**
 * What another store has counted, when its period ends about then. That store goes by a clock of its own, so of the ends
 * that are known here it is the closest. Nothing when that is the end of the period before.
 */
export function periodSeen(
  limit: StoreLimit,
  used: number,
  endsAbout: number,
  now: number,
): Period | undefined {
  const borders: readonly number[] = limit.periods ?? [];
  const [first = 0, ...ends] = borders;
  const endsAt = ends.reduce(
    (closest, end) => (Math.abs(end - endsAbout) < Math.abs(closest - endsAbout) ? end : closest),
    first,
  );
  const beganAt = borders[borders.indexOf(endsAt) - 1];
  return beganAt === undefined
    ? undefined
    : { endsAt, lengthMs: endsAt - beganAt, since: now, used };
}

/** How long it lasts, or 0 when nothing of it is used. */
export function periodEndMs({ endsAt, used }: Period, now: number): number {
  return used > 0 ? endsAt - now : 0;
}

/** What a later correction needs to know, for a charge of this moment. */
export function markPeriod({ endsAt }: Period, units: number, now: number): string {
  return writePeriodMark({ endsAt, chargedAt: now, atMost: units });
}

interface PeriodMark {
  readonly endsAt: number;
  readonly chargedAt: number;
  /** The most that can be given back of this charge. */
  readonly atMost: number;
}

function writePeriodMark({ endsAt, chargedAt, atMost }: PeriodMark): string {
  return `${endsAt}:${chargedAt}:${atMost}`;
}

function readPeriodMark(text: string): PeriodMark {
  const [endsAt = 0, chargedAt = 0, atMost = 0] = text.split(":").map(Number);
  return { endsAt, chargedAt, atMost };
}

export interface CorrectedPeriod {
  readonly period: Period;
  readonly mark: string;
}

/**
 * Changes a charge by so many units, up or down, after its real cost is known. Nothing when the period of the charge is
 * over, or when a lower cost has nothing to give back, because the count was forgotten since.
 */
export function correctPeriod(
  stored: Period | undefined,
  limit: StoreLimit,
  mark: string,
  change: number,
  now: number,
): CorrectedPeriod | undefined {
  const { endsAt, chargedAt, atMost } = readPeriodMark(mark);
  const period = findPeriod(stored, limit, now);
  if (period === undefined || period.endsAt !== endsAt) return undefined;
  const holdsCharge = period.since <= chargedAt;
  if (change < 0) {
    if (!holdsCharge) return undefined;
    const given = Math.min(-change, atMost, period.used);
    return {
      period: { ...period, used: period.used - given },
      mark: writePeriodMark({ endsAt, chargedAt, atMost: atMost - given }),
    };
  }
  return {
    period: { ...period, used: period.used + change },
    mark: writePeriodMark(
      holdsCharge
        ? { endsAt, chargedAt, atMost: atMost + change }
        : { endsAt, chargedAt: now, atMost: change },
    ),
  };
}
