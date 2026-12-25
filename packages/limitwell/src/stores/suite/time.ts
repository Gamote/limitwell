import { monotonicMs } from "../../platform/clock.js";
import { sleep } from "../../platform/timers.js";

/** A call as a test sees it. The store decided it at some moment between the two, on a clock of its own. */
export interface Span {
  readonly sentAt: number;
  readonly answeredAt: number;
}

/**
 * How far the clock of a store and that of a test may be apart at the end of a test, in milliseconds: a store
 * may count in whole milliseconds, and no two clocks run equally fast.
 */
export const CLOCK_MARGIN_MS = 3;

/** How much a store may tell too much, since it rounds up. */
export const ROUNDED_UP_MS = 1;

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/**
 * Waits at least so long: a timer alone can fire a millisecond early. A test waits like this, also where it could
 * move the clock, when a store may let its server forget: the server has a clock of its own.
 */
export async function waitInRealTime(ms: number): Promise<void> {
  const until = monotonicMs() + ms;
  for (let rest = ms; rest > 0; rest = until - monotonicMs()) await sleep(Math.ceil(rest));
}

/** How far the clock of the day is ahead of the steady one, to within a millisecond. */
function dayAheadMs(): number {
  return Date.now() - monotonicMs();
}

/** The time of one test. Where the clock of a store can be moved, it is moved instead of waiting. */
export class TestClock {
  readonly #move: ((ms: number) => unknown) | undefined;
  /** How far it was moved instead of waiting. */
  #ahead = 0;
  readonly #dayAheadMs = dayAheadMs();

  constructor(move?: (ms: number) => unknown) {
    this.#move = move;
  }

  now(): number {
    return monotonicMs() + this.#ahead;
  }

  /** Waits at least so long. */
  async waitFor(ms: number): Promise<void> {
    if (ms <= 0) return;
    if (this.#move === undefined) return waitInRealTime(ms);
    const whole = Math.ceil(ms);
    await this.#move(whole);
    this.#ahead += whole;
  }

  /** Waits until so many milliseconds have passed since the store has decided a call for certain. */
  waitSince(call: Span, ms: number): Promise<void> {
    return this.waitFor(call.answeredAt + ms - this.now());
  }

  /** Waits as long as a store has told, and in real time half a millisecond more: no two clocks run equally fast. */
  waitAsTold(ms: unknown): Promise<void> {
    if (typeof ms !== "number") throw new Error(`Expected a time to wait, got ${String(ms)}`);
    return this.waitFor(this.#move === undefined ? ms + 0.5 : ms);
  }

  /** Moves the clock of the store alone, as when somebody sets it. The time of the test doesn't go along. */
  async jump(ms: number): Promise<void> {
    await this.#move?.(ms);
  }

  /**
   * Whether the clock of the day was corrected since the test began, as a virtual machine does with its own now and then.
   * A right store that counts by it is then further off than a test allows.
   */
  wasCorrected(): boolean {
    return Math.abs(dayAheadMs() - this.#dayAheadMs) > 1;
  }

  /** Side by side while they wait in real time, and one after the other where each would move the same clock. */
  async runAll<Item>(
    items: readonly Item[],
    work: (item: Item, index: number) => Promise<void>,
  ): Promise<void> {
    if (this.#move === undefined) {
      const all = await Promise.allSettled(items.map((item, i) => work(item, i)));
      const errors = all.flatMap((one) => (one.status === "rejected" ? [one.reason] : []));
      // A broken rule says more than a slow computer.
      if (errors.length > 0)
        throw errors.find((error) => !(error instanceof TooSlowError)) ?? errors[0];
      return;
    }
    for (const [i, item] of items.entries()) await work(item, i);
  }
}

/** Whether a call was answered before so many milliseconds had passed since the store decided an earlier one. */
export function answeredWithin(ms: number, since: Span, call: Span): boolean {
  return call.answeredAt < since.sentAt + ms - CLOCK_MARGIN_MS;
}

/** What a test wanted to look at was over before it could. The test then begins anew. */
export class TooSlowError extends Error {}

/**
 * Ends the test when so many milliseconds after an earlier call may have been over at this one, since the computer was
 * busy or the store is far away. Then there is nothing left to look at, and a right store would fail.
 */
export function expectInTime(ms: number, since: Span, call: Span): void {
  if (answeredWithin(ms, since, call)) return;
  const took = Math.round(call.answeredAt - since.sentAt);
  throw new TooSlowError(`its calls took ${took} ms, and what they look at lasts ${ms} ms`);
}

/**
 * The shortest and the longest time that a store can tell at a call, for something that comes so many
 * milliseconds after an earlier call.
 */
export function timeLeft(
  ms: number,
  since: Span,
  call: Span,
): readonly [least: number, most: number] {
  const least = since.sentAt + ms - call.answeredAt - CLOCK_MARGIN_MS;
  const most = since.answeredAt + ms - call.sentAt + CLOCK_MARGIN_MS;
  return [Math.max(0, least), Math.max(0, most) + ROUNDED_UP_MS];
}
