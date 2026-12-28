import type { LimitState, Reason } from "./answer.js";
import type { Notice } from "./notice.js";

/** What happened at one limit. */
export const Outcome = {
  /** It had room, also when another limit refused the request. */
  PASSED: "PASSED",
  /** Passed after it had waited. */
  WAITED: "WAITED",
  /** It had no room, and the request was refused. */
  REFUSED: "REFUSED",
  /** A log-only limit had no room. */
  WOULD_REFUSE: "WOULD_REFUSE",
  /** The limit was not for this caller, or is switched off. */
  SKIPPED: "SKIPPED",
  /** The store was away: decided by `whenStoreDown`. */
  WITHOUT_STORE: "WITHOUT_STORE",
} as const;
export type Outcome = (typeof Outcome)[keyof typeof Outcome];

/** What one limit did with a request. */
export interface LimitDecision {
  readonly name: string;
  readonly outcome: Outcome;
  /** What your app gave: don't write it to a log when that is a token. */
  readonly who: unknown;
  /** The units that the request asked for, before anybody knew what it costs in the end. */
  readonly cost: number;
  /** Absent when the store wasn't asked, or gave no answer. */
  readonly state?: LimitState;
}

/** One request, once, when it has been decided. */
export interface Decision {
  readonly limiter: string;
  readonly ok: boolean;
  /** Why it was refused. */
  readonly reason?: Reason;
  /**
   * One for each limit that had a say, and for each that was skipped. When the caller left, or the process is closing, no
   * limit had one.
   */
  readonly limits: readonly LimitDecision[];
  /** From its arrival to its answer, for a request that had to wait. Else 0. */
  readonly waitedMs: number;
  /** Time spent in calls to the store. 0 for `memory()`, which answers at once, and when the store was away and not asked. */
  readonly storeMs: number;
}

/** Work that was let in has ended. */
export interface EndedWork {
  readonly limiter: string;
  /** The limits that had counted it, by their names. Empty when all of them were skipped. */
  readonly limits: readonly string[];
  /** From the moment it was let in until it ended. */
  readonly heldMs: number;
}

/** What goes on at one limit, in this process. */
export interface LimitActivity {
  readonly limit: string;
  /** How much work holds a place there. Always 0 for a rate, which counts and holds nothing. */
  readonly open: number;
  /** How many requests wait for room there. */
  readonly waiting: number;
}

/**
 * Watches everything. Each function is called at once and nobody waits for a promise it gives back, but the request
 * waits while it runs, so keep it short. An error thrown in here is reported and changes no decision.
 */
export interface Observer {
  /** Called for each request, once it is decided and before the app gets its answer. */
  decision?(decision: Decision): void;
  /** Called for every single notice, also for those that the log leaves out within the hour. */
  notice?(notice: Notice): void;
  /**
   * Called when the work of `run` or `hold` has ended, or a request that held a place in a web framework. Also when it
   * threw or ran too long.
   */
  ended?(work: EndedWork): void;
  /** Called once, with a function that reads what is going on in this process now. After `close` it gives an empty list. */
  start?(limiter: string, now: () => readonly LimitActivity[]): void;
}
