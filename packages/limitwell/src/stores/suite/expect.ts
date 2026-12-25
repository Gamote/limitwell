/** The advice for a store in which the second time of a call has changed something. */
export const KNOW_CALLS_AGAIN =
  "A client sends a call again when its connection broke before the answer. So keep `process` and `number` of each call for `REMEMBER_CALLS_MS`, and change nothing when both come again";

/**
 * Fails the test unless both are the same. `what` begins the message: "a rate: what is left after request 3". `advice`
 * ends it, where whoever writes a store can't see from two numbers what is missing.
 */
export function expectSame(
  actual: unknown,
  expected: unknown,
  what: string,
  advice?: string,
): void {
  if (show(actual) !== show(expected)) fail(what, show(expected), actual, advice);
}

/** Fails the test unless the number lies between the two, both included. */
export function expectBetween(actual: unknown, least: number, most: number, what: string): void {
  if (typeof actual === "number" && actual >= least && actual <= most) return;
  const expected =
    most === Number.POSITIVE_INFINITY
      ? `at least ${round(least)}`
      : `${round(least)} to ${round(most)}`;
  fail(what, expected, actual);
}

/** Fails the test unless it is true. `message` says what is wrong, with the numbers that show it. */
export function expectTrue(fact: boolean, message: string): void {
  if (!fact) throw new Error(message);
}

function fail(what: string, expected: string, actual: unknown, advice?: string): never {
  const end = advice === undefined ? "" : `. ${advice}`;
  throw new Error(`${what}: expected ${expected}, got ${show(actual)}${end}`);
}

function show(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(show).join(", ")}]`;
  if (typeof value === "string") return JSON.stringify(value);
  return String(typeof value === "number" ? round(value) : value);
}

/** Times are measured in parts of a millisecond that nobody wants to read. */
function round(amount: number): number {
  return Math.round(amount * 1000) / 1000;
}
