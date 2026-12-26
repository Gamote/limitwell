import type { StoreCall } from "limitwell/store";

// What the store needs of its platform, whose types aren't loaded.
declare const AbortController: new () => StoreCall;
declare const crypto: { randomUUID(): string };
declare const performance: { now(): number };
declare const setImmediate: ((work: () => void) => unknown) | undefined;

export function createAbortController(): StoreCall {
  return new AbortController();
}

/** Milliseconds since some moment in the past. Unlike the time of day it never goes back. */
export function monotonicMs(): number {
  return performance.now();
}

/** A text that no other process has. */
export function randomId(): string {
  return crypto.randomUUID();
}

/**
 * Runs the work when everything has been handled that arrived together. Not every platform can tell. It is looked up only
 * once, so that a test which moves the clock later doesn't stop it.
 */
export const atEndOfTurn: ((work: () => void) => void) | undefined =
  typeof setImmediate === "function" ? setImmediate : undefined;
