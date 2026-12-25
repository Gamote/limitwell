import type { Claim } from "../claims/claim.js";
import { CountedBy } from "../claims/counted-by.js";
import { LimitKind } from "../limits/limit.js";
import type { LimitState } from "../reports/answer.js";
import { NEVER, type StoreLimit, type StoreLimitAnswer } from "../stores/store.js";

export function describeState(
  limit: StoreLimit,
  { left, fullAgainMs }: StoreLimitAnswer,
): LimitState {
  const { size, kind } = limit;
  return kind === LimitKind.CONCURRENCY ? { size, left } : { size, left, fullAgainMs };
}

/** What each limit holds after a claim was counted. */
export function describeStates({
  parts,
  lastCheck,
}: Pick<Claim, "parts" | "lastCheck">): Record<string, LimitState> {
  if (lastCheck === undefined) return {};
  const isAlone = lastCheck.by === CountedBy.PROCESS;
  const states: Record<string, LimitState> = {};
  parts.forEach((part, at) => {
    const answer = lastCheck.limits[at];
    if (answer === undefined) return;
    if (!isAlone) states[part.name] = describeState(part.limit, answer);
    // What one process counts alone says nothing about the others. But that a limit of 0 lets nobody through, or that
    // this request is too large for it, holds everywhere.
    else if (answer.waitMs === NEVER) states[part.name] = { size: part.here.size, left: 0 };
  });
  return states;
}
