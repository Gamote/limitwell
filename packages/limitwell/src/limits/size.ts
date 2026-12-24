import { describe, describeNumber } from "../reports/describe.js";
import type { Caller, CallerId, CallerWithPlan, Everyone } from "./caller.js";
import { LimitError } from "./limit-error.js";

/**
 * One number for everybody, one for each plan, or a function of the caller. What a function answers is
 * rounded down, but not to 0. A plan that isn't listed gets the smallest number above 0, and that is
 * reported. Beside a function you write a `fallback`.
 */
export type Size = number | { readonly [plan: string]: number } | ((who: never) => number);

/** What has to be said about a caller, for a limit of this size. */
export type WhoFor<S> = S extends number
  ? CallerId | Everyone
  : S extends (who: infer Who) => number
    ? unknown extends Who
      ? CallerId | Everyone
      : Who
    : CallerWithPlan<keyof S & string>;

/** The same when a second function takes this caller. */
export type WhoForBoth<S, Who> = [WhoFor<S>] extends [Who]
  ? WhoFor<S>
  : [CallerId | Everyone] extends [WhoFor<S>]
    ? Who
    : WhoFor<S> & Who;

/** Nothing when the size's function takes something that names a caller, and else a sentence. */
export type NamesCaller<S> = S extends (who: infer Who) => number
  ? unknown extends Who
    ? unknown
    : [Who] extends [Caller]
      ? unknown
      : "The function has to take a caller: a name, or an object with an `id`"
  : unknown;

/** A second number beside the size: one for everybody, or in the same shape as the size. */
export type Beside<S> =
  | number
  | (S extends number
      ? never
      : S extends (who: infer Who) => number
        ? (who: Who) => number
        : { readonly [Plan in keyof S]: number });

/** A size as the settings keep it, whatever its function takes. */
export type CheckedSize = number | Readonly<Record<string, number>> | ((who: unknown) => unknown);

/** More than any app counts, and few enough to calculate with in microseconds. */
const LARGEST = 1e12;

/** A number, which may still have to be rounded, or be too large to count with. */
export function isUsable(amount: unknown): amount is number {
  return typeof amount === "number" && amount >= 0 && Number.isFinite(amount);
}

export function isWhole(amount: unknown): amount is number {
  return isUsable(amount) && Number.isInteger(amount);
}

/** Whoever has a little of something isn't shut out. */
export function roundSize(amount: number): number {
  return amount === 0 ? 0 : Math.min(LARGEST, Math.max(1, Math.floor(amount)));
}

/** A cost as it is counted. What is more than any size can be stays so, and fits nowhere. */
export function countableCost(cost: number): number {
  return Math.min(LARGEST + 1, Math.ceil(cost));
}

/** What to do about a size that is too large to count with. Empty for every other number. */
export function adviseOnLargest(amount: unknown): string {
  if (typeof amount !== "number" || amount <= LARGEST || Number.isNaN(amount)) return "";
  return `. The largest is ${describeNumber(LARGEST)}. Count in something larger, or write \`skip\` for a caller who has no limit`;
}

/** Checks a size from the settings. `what` begins the sentence of the error, such as "The limit". */
export function checkSize(size: unknown, what: string): CheckedSize {
  if (typeof size === "function") return size as (who: unknown) => unknown;
  if (typeof size !== "object" || size === null) return checkNumber(size, what);
  const plans = Object.entries(size);
  if (plans.length === 0)
    throw new LimitError(`${what} has no plan. Write one, such as { free: 100 }`);
  // A copy, so that nobody changes a limit by changing the object it was made from.
  return Object.fromEntries(
    plans.map(([plan, amount]) => [plan, checkNumber(amount, `${what} for "${plan}"`)]),
  );
}

/** The same for one number. */
export function checkNumber(amount: unknown, what: string): number {
  if (isWhole(amount) && amount <= LARGEST) return amount;
  throw new LimitError(
    `${what} is ${describe(amount)}${adviseOnLargest(amount) || ". Write a whole number, 0 or more"}`,
  );
}
