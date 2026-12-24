declare const performance: { now(): number };

/** Milliseconds since some moment in the past. Unlike the time of day it never goes back. */
export function monotonicMs(): number {
  return performance.now();
}
