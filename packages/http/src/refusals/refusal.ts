import { LimitKind, Reason, type Refused } from "limitwell";
import { STATUS_CODES } from "./status-codes.js";
import { wholeSeconds } from "./whole-seconds.js";

interface Told {
  readonly status: number;
  readonly text: string;
}

const OVER_LIMIT: Told = { status: 429, text: "Too many requests" };

const TOLD: Readonly<Record<Reason, Told>> = {
  [Reason.OVER_LIMIT]: OVER_LIMIT,
  [Reason.TOO_MANY_WAITING]: { status: 429, text: "Too many requests are waiting" },
  [Reason.NEVER_FITS]: { status: 413, text: "This request is larger than its limit" },
  [Reason.BAD_COST]: { status: 400, text: "The size of this request can't be used" },
  [Reason.STORE_DOWN]: { status: 503, text: "Try again later" },
  [Reason.CLOSING]: { status: 503, text: "The server is shutting down" },
  // Nobody is there to get it.
  [Reason.CALLER_LEFT]: OVER_LIMIT,
};

const OVER_LIMIT_OF: Readonly<Partial<Record<LimitKind, Told>>> = {
  [LimitKind.QUOTA]: { status: 429, text: "The quota is used up" },
  [LimitKind.CONCURRENCY]: { status: 429, text: "Too many requests at the same time" },
  [LimitKind.FAILURES]: { status: 429, text: "Too many attempts" },
};

/** At a rate or a quota that counts something else than requests, one large request can be too much. */
const TOO_LITTLE_LEFT: Told = { status: 429, text: "Not enough is left for this request" };

const NOBODY_GETS_THROUGH: Told = { status: 403, text: "Not allowed" };

/** What the answer has to know about the limit that refused. */
interface RefusingLimit {
  readonly kind: LimitKind;
  /** Does it count something else than requests, such as tokens? */
  readonly countsUnit: boolean;
}

/** What a caller is told about a refusal, for any framework. */
interface HttpRefusal {
  readonly status: number;
  /** Whole seconds, when a time is known. */
  readonly retryAfter?: number;
  /** For a person, with the time to come back. */
  readonly sentence: string;
  /** What our answers add to every form of an error. */
  readonly about: { readonly limit?: string; readonly reason: Reason };
}

/** Without `by`, no limit refused. */
export function describeRefusal(refused: Refused, by: RefusingLimit | undefined): HttpRefusal {
  const { reason, limit, retryAfterMs, retryAfterSeconds } = refused;
  const { status, text } = choose(refused, by);
  return {
    status,
    ...(retryAfterSeconds === undefined ? {} : { retryAfter: retryAfterSeconds }),
    sentence:
      retryAfterMs === undefined ? text : `${text}. Try again in ${waitInWords(retryAfterMs)}`,
    about: { ...(limit === undefined ? {} : { limit }), reason },
  };
}

function choose({ reason, limit, limits }: Refused, by: RefusingLimit | undefined): Told {
  if (reason === Reason.OVER_LIMIT) return chooseOverLimit(by);
  const isShut = limit !== undefined && limits[limit]?.size === 0;
  if (reason === Reason.NEVER_FITS && isShut) return NOBODY_GETS_THROUGH;
  // A newer version of the core may know one more.
  return TOLD[reason] ?? OVER_LIMIT;
}

function chooseOverLimit(by: RefusingLimit | undefined): Told {
  if (by === undefined) return OVER_LIMIT;
  if (by.countsUnit && by.kind !== LimitKind.CONCURRENCY) return TOO_LITTLE_LEFT;
  return OVER_LIMIT_OF[by.kind] ?? OVER_LIMIT;
}

const UNITS = [
  { name: "day", seconds: 86_400 },
  { name: "hour", seconds: 3600 },
  { name: "minute", seconds: 60 },
] as const;

/** In the largest unit of which there are more than two, rounded up. */
function waitInWords(ms: number): string {
  const seconds = Math.max(1, wholeSeconds(ms));
  const unit = UNITS.find((one) => seconds > 2 * one.seconds) ?? { name: "second", seconds: 1 };
  const amount = Math.ceil(seconds / unit.seconds);
  return `${amount} ${unit.name}${amount === 1 ? "" : "s"}`;
}

/** The standard format for errors, RFC 9457. `about:blank` says that there is no more to it than the status. */
export function describeProblem({ status, sentence, about }: HttpRefusal) {
  return { type: "about:blank", title: phrase(status), status, detail: sentence, ...about };
}

/** Node still calls 413 by its older name. */
function phrase(status: number): string | undefined {
  return status === 413 ? "Content Too Large" : STATUS_CODES[status];
}
