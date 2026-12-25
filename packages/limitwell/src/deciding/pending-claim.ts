import type { Claim } from "../claims/claim.js";
import { CountedBy } from "../claims/counted-by.js";
import type { PlatformAbortSignal } from "../platform/abort.js";
import type { Cancel } from "../platform/timers.js";
import { type Allowed, describeRefused, Reason, type Refused } from "../reports/answer.js";
import type { Line, LineRefusal, Waiter } from "../waiting/line.js";
import { describeStates } from "./states.js";

/** A claim and its answer. */
export interface Decided {
  readonly claim: Claim;
  readonly answer: Allowed<string> | Refused;
}

/** When nobody has counted it, the answer says nothing about its limits. */
export function letClaimIn(claim: Claim, isCounted = true): Decided {
  claim.isOver = true;
  return { claim, answer: { ok: true, limits: isCounted ? describeStates(claim) : {} } };
}

export function refuseClaim(
  claim: Claim,
  { reason, part, waitMs, fullAgainMs }: LineRefusal,
): Decided {
  claim.isOver = true;
  const limits =
    part === undefined || fullAgainMs === undefined
      ? describeStates(claim)
      : { [part.name]: { size: part.limit.size, left: 0, fullAgainMs } };
  if (part !== undefined && isBehindOthers(claim, reason))
    limits[part.name] ??= { size: part.limit.size, left: 0 };
  return { claim, answer: describeRefused({ reason, limit: part?.name, waitMs, limits }) };
}

/** Where others wait already, the store isn't asked, and there is nothing left for whoever comes after them. */
function isBehindOthers({ lastCheck }: Claim, reason: Reason): boolean {
  const isFull = reason === Reason.OVER_LIMIT || reason === Reason.TOO_MANY_WAITING;
  return isFull && lastCheck?.by !== CountedBy.PROCESS;
}

export interface PendingOptions {
  readonly signal: PlatformAbortSignal | undefined;
  /** It has its answer, so it no longer waits anywhere. */
  readonly whenOver: (waiter: Waiter) => void;
}

/** A claim until it has its answer. Only the first answer counts. */
export class PendingClaim implements Waiter {
  readonly claim: Claim;
  readonly decided: Promise<Decided>;
  line: Line | undefined;
  asksFor: Line | undefined;
  isAnswerOld = false;
  round = 0;
  unitsUnderWay = 0;
  unjudgedUntil: number | undefined;
  cancelTimeout: Cancel | undefined;
  looksUntil = 0;
  readonly #options: PendingOptions;
  #resolve: (decided: Decided) => void = () => undefined;
  #reject: (error: unknown) => void = () => undefined;
  readonly #whenCallerLeft = () => this.refuse({ reason: Reason.CALLER_LEFT });

  constructor(claim: Claim, options: PendingOptions) {
    this.claim = claim;
    this.#options = options;
    this.decided = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    if (options.signal?.aborted) this.#whenCallerLeft();
    else options.signal?.addEventListener("abort", this.#whenCallerLeft, { once: true });
  }

  letIn(isCounted: boolean): void {
    if (this.#end()) this.#resolve(letClaimIn(this.claim, isCounted));
  }

  refuse(refusal: LineRefusal): void {
    if (this.#end()) this.#resolve(refuseClaim(this.claim, refusal));
  }

  fail(error: unknown): void {
    if (this.#end()) this.#reject(error);
  }

  /** Answers whether this was the first time. */
  #end(): boolean {
    if (this.claim.isOver) return false;
    this.claim.isOver = true;
    this.#options.signal?.removeEventListener("abort", this.#whenCallerLeft);
    this.#options.whenOver(this);
    return true;
  }
}
