import { afterEach, beforeEach, vi } from "vitest";

const START = Date.UTC(2026, 0, 1);
export const SECOND = 1000;
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** In every test of the file time stands still until the test moves it, so a busy computer changes nothing. */
export function moveTimeByHand(): void {
  beforeEach(() => {
    vi.useFakeTimers({ now: START });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

/** Lets time pass, with everything that is due meanwhile. */
export async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

export interface Followed<T> {
  /** Absent for as long as there is none. */
  answer?: T;
  afterMs?: number;
}

/** Notes the answer of something that may have to wait, and when it came. */
export function follow<T>(asked: Promise<T>): Followed<T> {
  const followed: Followed<T> = {};
  const from = performance.now();
  void asked.then((answer) => {
    followed.answer = answer;
    followed.afterMs = performance.now() - from;
  });
  return followed;
}
