// What the store needs of its platform, whose types aren't loaded.
declare const performance: { now(): number };
declare function setTimeout(work: () => void, ms: number): unknown;
declare function clearTimeout(timer: unknown): void;

/** Milliseconds since some moment in the past. Unlike the time of day it never goes back. */
export function monotonicMs(): number {
  return performance.now();
}

/** Runs the work later, unless what this returns is called before. */
export function after(ms: number, work: () => void): () => void {
  const timer = setTimeout(work, ms);
  return () => clearTimeout(timer);
}
