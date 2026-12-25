import type { WhyNotAsked } from "../claims/claim-reader.js";
import { LimitKind } from "../limits/limit.js";

/** What follows the name of a limit whose kind can't be asked in this way, in the editor and at run time. */
export const NOT_TAKEN =
  "counts until the work has ended, so it can't be taken. Use run(), or hold()";
export const NOT_PAUSED = "is not a rate, so it can't be paused";
export const NOT_RESET = "counts work that runs, and forgetting it wouldn't end it";
const WITHOUT_FAILED =
  "counts failed attempts, so run() has to know which failed. Write `failed`, such as { failed: (right) => !right }";
/** A pause ends with one request after the other, which is what a block keeps out. */
const BLOCK_NOT_PAUSED =
  "has a block, so it can't be paused: after a pause one request passes after the other, and the second would begin a block. Pause a limit for calls to somebody else, and block callers of your own";

export const whyNotTaken: WhyNotAsked = ({ kind }) =>
  kind === LimitKind.RATE || kind === LimitKind.QUOTA ? undefined : NOT_TAKEN;

export const whyNotRunWithoutFailed: WhyNotAsked = ({ kind }) =>
  kind === LimitKind.FAILURES ? WITHOUT_FAILED : undefined;

export const whyNotReset: WhyNotAsked = ({ kind }) =>
  kind === LimitKind.CONCURRENCY ? NOT_RESET : undefined;

export const whyNotPaused: WhyNotAsked = ({ kind, block }) => {
  if (kind !== LimitKind.RATE) return NOT_PAUSED;
  return block === undefined ? undefined : BLOCK_NOT_PAUSED;
};
