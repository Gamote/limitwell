import type { Checked, Claim, ClaimPart } from "../claims/claim.js";
import { CountedBy } from "../claims/counted-by.js";
import { monotonicMs } from "../platform/clock.js";
import type { Allowed, LimitState, Refused } from "../reports/answer.js";
import { type Decision, type LimitDecision, Outcome } from "../reports/observer.js";
import type { StoreLimitAnswer } from "../stores/store.js";

export type Answer = Allowed<string> | Refused;
type AnsweredPart = Pick<ClaimPart, "name" | "limit" | "givenCaller" | "cost" | "wasIn">;

export interface AnsweredClaim {
  readonly claim: Pick<Claim, "route" | "hasWaited" | "askedAt" | "storeMs"> & {
    readonly parts: readonly AnsweredPart[];
    readonly lastCheck:
      | (Pick<Checked, "by"> & { readonly limits: readonly (StoreLimitAnswer | undefined)[] })
      | undefined;
  };
  readonly answer: Answer;
}

export interface DecisionAbout {
  readonly limiter: string;
  /** The limits that weren't for this caller, or are switched off, with what the app gave for them. */
  readonly skipped: readonly { readonly name: string; readonly who: unknown }[];
}

/** What an observer gets to know about a claim that has its answer. */
export function describeDecision(
  { claim, answer }: AnsweredClaim,
  { limiter, skipped }: DecisionAbout,
): Decision {
  const { hasWaited, askedAt, storeMs, lastCheck } = claim;
  const limits = partsWithSay(claim, answer).flatMap((part, at) => {
    const outcome = readOutcome(part, at, claim, answer);
    const wasAsked = lastCheck?.by !== CountedBy.STORE || lastCheck.limits[at] !== undefined;
    // That it was let in there has been told already.
    if ((part.wasIn || !wasAsked) && outcome !== Outcome.REFUSED) return [];
    return [describeLimit(part, outcome, answer.limits[part.name])];
  });
  for (const { name, who } of skipped)
    limits.push({ name, outcome: Outcome.SKIPPED, who, cost: 0 });
  const waitedMs = hasWaited ? monotonicMs() - askedAt : 0;
  if (answer.ok) return { limiter, ok: true, limits, waitedMs, storeMs };
  return { limiter, ok: false, reason: answer.reason, limits, waitedMs, storeMs };
}

/** Not those that nobody asked, and none when the request left before they were asked. */
function partsWithSay({ parts, lastCheck }: AnsweredClaim["claim"], answer: Answer) {
  if (answer.ok || (answer.limit !== undefined && lastCheck !== undefined)) return parts;
  return parts.filter(({ name }) => name === answer.limit);
}

function describeLimit(
  { name, givenCaller: who, cost }: AnsweredPart,
  outcome: Outcome,
  state: LimitState | undefined,
): LimitDecision {
  return state === undefined ? { name, outcome, who, cost } : { name, outcome, who, cost, state };
}

/** `at` is its place among the counted ones. */
function readOutcome(
  { name, limit }: AnsweredPart,
  at: number,
  { lastCheck, hasWaited }: AnsweredClaim["claim"],
  answer: Answer,
): Outcome {
  if (!answer.ok && answer.limit === name) return Outcome.REFUSED;
  if (lastCheck?.by === CountedBy.PROCESS) return Outcome.WITHOUT_STORE;
  if (lastCheck?.limits[at]?.room === false) {
    if (!limit.enforced) return Outcome.WOULD_REFUSE;
    if (!answer.ok && answer.limit !== undefined) return Outcome.REFUSED;
  }
  return hasWaited ? Outcome.WAITED : Outcome.PASSED;
}
