import { afterEach, beforeEach, vi } from "vitest";
import { moreArrives, waitAtMost } from "./connections.ts";

export const SECOND = 1000;
export const MINUTE = 60_000;
export const DAY = 86_400_000;

/** Longer than any answer takes on a busy computer. Only a test that fails waits for it. */
const NEVER_MS = 4000;

/**
 * In every test of the file time stands still until the test moves it, so a busy computer changes nothing. Connections
 * go on by themselves, and `setImmediate` with them.
 */
export function moveTimeByHand(): void {
  beforeEach(() => {
    vi.useFakeTimers({
      now: Date.UTC(2026, 0, 1),
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

/** Lets time pass, with everything that is due meanwhile. */
export async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** Lets time pass up to the next thing that is due, and does it. */
export async function passToNext(): Promise<void> {
  await vi.advanceTimersToNextTimerAsync();
}

/** Everything that connections and promises have to say to each other by now is said, however busy the computer is. */
export async function settle(): Promise<void> {
  let isMoreToCome = true;
  while (isMoreToCome) {
    for (let round = 0; round < 10; round++) await new Promise((resolve) => setImmediate(resolve));
    isMoreToCome = await moreArrives();
  }
}

/** Waits for something that a connection brings about, however long the computer takes for it. */
export async function until(isTrue: () => boolean | Promise<boolean>): Promise<void> {
  const isOver = waitAtMost(NEVER_MS);
  while (!(await isTrue())) {
    if (isOver()) throw new Error(`It never came true: ${isTrue}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
