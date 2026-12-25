import type { StoreLimit } from "../store.js";
import { expectTrue } from "./expect.js";
import { millisecondsPerUnit } from "./limits.js";
import { CLOCK_MARGIN_MS, type Span } from "./time.js";

/** Units that were charged by one call. */
export interface Charge extends Span {
  readonly units: number;
}

/**
 * What can be in use at a call, worked out from the calls alone. A test complains only about what no moment
 * within the calls explains, so it doesn't fail because a computer is busy.
 */
export interface UseBounds {
  readonly least: number;
  readonly most: number;
}

export function charge(units: number, { sentAt, answeredAt }: Span): Charge {
  return { units, sentAt, answeredAt };
}

/** What the charges of the last period add up to, at a limit that counts exactly. */
export function countExactly(limit: StoreLimit, charges: readonly Charge[], seen: Span): UseBounds {
  const surely = charges.filter(({ sentAt, answeredAt }) => {
    return (
      answeredAt <= seen.sentAt && seen.answeredAt < sentAt + limit.countsForMs - CLOCK_MARGIN_MS
    );
  });
  const longest = limit.countsForMs + limit.groupMs + CLOCK_MARGIN_MS;
  const maybe = charges.filter(({ sentAt, answeredAt }) => {
    return sentAt < seen.answeredAt && seen.sentAt < answeredAt + longest;
  });
  return {
    least: sum(surely.map(({ units }) => units)),
    most: sum(maybe.map(({ units }) => units)),
  };
}

/** What the charges leave when they drain evenly. */
export function countAtPace(limit: StoreLimit, charges: readonly Charge[], seen: Span): UseBounds {
  const surely = charges.filter(({ answeredAt }) => answeredAt <= seen.sentAt);
  const maybe = charges.filter(({ sentAt }) => sentAt < seen.answeredAt);
  const early = surely.map(({ sentAt, units }) => ({ at: sentAt, units }));
  const late = maybe.map(({ answeredAt, units }) => ({
    at: Math.min(answeredAt, seen.sentAt),
    units,
  }));
  const pace = millisecondsPerUnit(limit);
  const margin = CLOCK_MARGIN_MS / pace;
  return {
    least: Math.max(0, drain(early, pace, seen.answeredAt) - margin),
    most: Math.max(0, drain(late, pace, seen.sentAt) + margin),
  };
}

/** What can be in use at a limit where nothing was corrected. */
export function countUse(limit: StoreLimit, charges: readonly Charge[], seen: Span): UseBounds {
  return (limit.countsForMs > 0 ? countExactly : countAtPace)(limit, charges, seen);
}

/** Wherever a period begins, it never holds more than the limit allows. */
export function expectNoPeriodOver(
  limit: StoreLimit,
  charges: readonly Charge[],
  what: string,
): void {
  const inOrder = [...charges].sort((a, b) => a.answeredAt - b.answeredAt);
  for (const from of inOrder) {
    let counted = 0;
    for (const { units, sentAt, answeredAt } of inOrder) {
      if (sentAt < from.sentAt) continue;
      counted += units;
      const lasts = answeredAt - from.sentAt + CLOCK_MARGIN_MS;
      const drained = limit.countsForMs === 0 ? lasts / millisecondsPerUnit(limit) : 0;
      if (limit.countsForMs > 0 && lasts >= limit.countsForMs) break;
      expectTrue(
        counted <= limit.size + drained,
        `${what}: ${counted} units counted within ${Math.ceil(lasts)} ms, where ${Math.floor(limit.size + drained)} may`,
      );
    }
  }
}

/** The level at the end. Below 0 when all of it has been gone for a while. */
function drain(
  charges: readonly { readonly at: number; readonly units: number }[],
  pace: number,
  until: number,
): number {
  let level = 0;
  let last = Number.NEGATIVE_INFINITY;
  for (const { at, units } of [...charges].sort((a, b) => a.at - b.at)) {
    level = Math.max(0, level - (at - last) / pace) + units;
    last = at;
  }
  return level - Math.max(0, until - last) / pace;
}

export function sum(all: readonly number[]): number {
  return all.reduce((total, one) => total + one, 0);
}
