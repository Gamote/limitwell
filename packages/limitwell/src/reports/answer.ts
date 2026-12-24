import { TIMER_EARLY_MS } from "../platform/timers.js";

/** Why a request was refused. */
export const Reason = {
  /** A limit has no room. */
  OVER_LIMIT: "OVER_LIMIT",
  /** It costs more than the limit can ever hold. */
  NEVER_FITS: "NEVER_FITS",
  /** So many requests wait already that this one can't. */
  TOO_MANY_WAITING: "TOO_MANY_WAITING",
  /** Its cost is no number, or below 0. */
  BAD_COST: "BAD_COST",
  /** The store is away, and a limit refuses meanwhile. */
  STORE_DOWN: "STORE_DOWN",
  /** The caller left before there was an answer. */
  CALLER_LEFT: "CALLER_LEFT",
  /** The process is closing. */
  CLOSING: "CLOSING",
} as const;
export type Reason = (typeof Reason)[keyof typeof Reason];

/** Can the same request pass at a later time? */
const CAN_RETRY: Readonly<Record<Reason, boolean>> = {
  OVER_LIMIT: true,
  NEVER_FITS: false,
  TOO_MANY_WAITING: true,
  BAD_COST: false,
  STORE_DOWN: true,
  CALLER_LEFT: true,
  CLOSING: true,
};

/** What a limit holds for one caller now. */
export interface LimitState {
  /** The most this limit holds at once: the limit itself, its `burst` when that is a number, or how much may be open. */
  readonly size: number;
  /** How much more this caller could do now. Whole and never below 0. */
  readonly left: number;
  /** When all of it is there again, if nothing else comes. Absent where nobody knows: at open work, and where others wait. */
  readonly fullAgainMs?: number;
}

/** By the limit's name. Absent for a limit that was skipped, decided without the store, or never asked. */
export type States<Name extends PropertyKey> = { readonly [N in Name]?: LimitState };

/** Every limit had room, and the request has been counted. */
export interface Allowed<Name extends PropertyKey> {
  readonly ok: true;
  /** What is left: `answer.limits.perUser?.left`. */
  readonly limits: States<Name>;
}

/** A limit had no room, or something else was in the way, as `reason` says. The request was counted nowhere. */
export interface Refused<Name extends PropertyKey = string> {
  readonly ok: false;
  /** What was in the way. */
  readonly reason: Reason;
  /**
   * The limit that refused; when several did, the one with the longest time. Absent when no limit did: the caller left,
   * or the process is closing.
   */
  readonly limit?: Name;
  /** Can the same request pass at a later time? `retryAfterMs` says when, which can be weeks away for a quota. */
  readonly canRetry: boolean;
  /**
   * Asking earlier is in vain. For rates and quotas it is exact: whoever waits this long gets in, if nobody else was
   * faster. A timer can't wait for more than 24.8 days and ends at once then, so give up when it is too long. Absent
   * when only open work is in the way, since nobody knows when that ends.
   */
  readonly retryAfterMs?: number;
  /**
   * The same for a stranger: whole seconds, at least 1, a little spread so that not all come back at once. Absent when
   * `retryAfterMs` is.
   */
  readonly retryAfterSeconds?: number;
  /** What is left at each limit that was asked. */
  readonly limits: States<Name>;
}

export interface Refusal {
  readonly reason: Reason;
  readonly limit?: string | undefined;
  /** When there is room again, if that is known. */
  readonly waitMs?: number | "NEVER" | undefined;
  readonly limits?: States<string>;
}

export function describeRefused({ reason, limit, waitMs, limits = {} }: Refusal): Refused {
  const canRetry = CAN_RETRY[reason];
  // Written out, since most refusals come by here, and objects that are put together cost several times as much.
  if (limit === undefined) return { ok: false, reason, canRetry, limits };
  if (typeof waitMs !== "number" || waitMs <= 0)
    return { ok: false, reason, limit, canRetry, limits };
  // A store may answer a fraction, which a timer cuts off.
  const retryAfterMs = Math.ceil(waitMs) + TIMER_EARLY_MS;
  const retryAfterSeconds = secondsForStrangers(retryAfterMs);
  return { ok: false, reason, limit, canRetry, retryAfterMs, retryAfterSeconds, limits };
}

/** Up to a fifth longer, and at most a minute, so that callers who were refused together don't come back together. */
function secondsForStrangers(waitMs: number): number {
  const seconds = Math.max(1, Math.ceil(waitMs / 1000));
  const spread = Math.min(60, Math.max(1, Math.floor(seconds / 5)));
  return seconds + Math.floor(Math.random() * (spread + 1));
}
