type Timer = unknown;
declare function setTimeout(work: () => void, ms: number): Timer;
declare function clearTimeout(timer: Timer): void;
declare function setInterval(work: () => void, ms: number): Timer;
declare function clearInterval(timer: Timer): void;
declare function queueMicrotask(work: () => void): void;
declare const setImmediate: ((work: () => void) => unknown) | undefined;

/** A timer for whole milliseconds can fire so much too early. */
export const TIMER_EARLY_MS = 1;

/** Since a time was told, a moment has passed, and a timer cuts off the fraction: 999.97 ms have to stay a second. */
const JUST_PASSED_MS = 0.05;

/** Ends what was started. Calling it again, or too late, does nothing. */
export type Cancel = () => void;

/** What was due already comes as soon as it can. Node warns about a time below 0. */
export function after(ms: number, work: () => void): Cancel {
  const timer = setTimeout(work, Math.max(0, ms + JUST_PASSED_MS));
  return () => clearTimeout(timer);
}

/** Work that is due once and doesn't keep the process alive. */
export function afterInBackground(ms: number, work: () => void): Cancel {
  const timer = setTimeout(work, ms);
  letProcessEnd(timer);
  return () => clearTimeout(timer);
}

/** Work that repeats and doesn't keep the process alive. */
export function everyInBackground(ms: number, work: () => void): Cancel {
  const timer = setInterval(work, ms);
  letProcessEnd(timer);
  return () => clearInterval(timer);
}

/** Only Node's timers keep a process alive, and only they have `unref`. */
function letProcessEnd(timer: Timer): void {
  (timer as { unref?(): void }).unref?.();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Runs the work when everything has been handled that arrived together, such as requests of several connections. Not
 * every platform can tell. It is looked up only once, so that a test which moves the clock later doesn't stop it.
 */
export const atEndOfTurn: ((work: () => void) => void) | undefined =
  typeof setImmediate === "function" ? setImmediate : undefined;

/** Runs the work when the code that is running now has returned. */
export function soon(work: () => void): void {
  queueMicrotask(work);
}
