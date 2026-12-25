import { LimitKind } from "../limits/limit.js";
import { TIMER_EARLY_MS } from "../platform/timers.js";
import { Reason } from "../reports/answer.js";
import { NEVER, type StoreLimit, type StoreLimitAnswer } from "../stores/store.js";
import { sharesLine } from "./caller-in-line.js";
import type { Checked, Claim, ClaimPart } from "./claim.js";
import { CountedBy } from "./counted-by.js";

export const VerdictKind = {
  PASS: "PASS",
  REFUSE: "REFUSE",
  WAIT: "WAIT",
} as const;
export type VerdictKind = (typeof VerdictKind)[keyof typeof VerdictKind];

/** A limit without room, and what the store said about it. */
export interface FullLimit {
  readonly part: ClaimPart;
  readonly answer: StoreLimitAnswer;
}

export interface RefuseVerdict {
  readonly kind: "REFUSE";
  readonly reason: Reason;
  readonly part: ClaimPart;
  readonly waitMs: StoreLimitAnswer["waitMs"];
  /** A limit that real failures fill, so that everybody who waits there can be refused too. */
  readonly fullOfFailures?: FullLimit | undefined;
}

export interface WaitVerdict extends FullLimit {
  readonly kind: "WAIT";
}

export type Verdict = { readonly kind: "PASS" } | RefuseVerdict | WaitVerdict;
export const PASS: Verdict = { kind: VerdictKind.PASS };

/** What the answers of all limits mean together. `claim.counted` is the one before. */
export function judge(
  { parts, askedAt, lastCheck: before }: Pick<Claim, "parts" | "askedAt" | "lastCheck">,
  checked: Checked,
  now: number,
): Verdict {
  const { refusedAt } = checked;
  if (refusedAt !== undefined) return refuseVerdict(Reason.STORE_DOWN, refusedAt);
  if (checked.admitted) return PASS;
  const full = findFull(parts, checked);
  const [first] = full;
  if (first === undefined) return PASS;

  const never = full.find(({ answer }) => answer.waitMs === NEVER);
  if (never !== undefined) {
    // Only the smaller number of one process can't hold it, and that one goes when the store is back.
    const isAlone = checked.by === CountedBy.PROCESS;
    const fitsInStore = never.part.limit.units <= never.part.limit.size;
    return refuseVerdict(
      isAlone && fitsInStore ? Reason.STORE_DOWN : Reason.NEVER_FITS,
      never.part,
    );
  }

  let longest: FullLimit | undefined;
  for (const one of full)
    if (refusesNow(one, askedAt, now) && isFullForLonger(one, longest)) longest = one;
  if (longest === undefined) {
    // Until its own limit has room, it could make no use of what it keeps. But others of the same caller may fill that
    // limit again and again, so it goes there only once.
    const isInVain = before === undefined && keepsRoom(first.part);
    const own = isInVain ? full.find(({ part }) => !sharesLine(part)) : undefined;
    return { kind: VerdictKind.WAIT, ...(own ?? first) };
  }
  const over = refuseVerdict(Reason.OVER_LIMIT, longest.part, longest.answer.waitMs);
  const fullOfFailures = full.find(({ part, answer }) => isFullOfFailures(part, answer));
  return fullOfFailures === undefined ? over : { ...over, fullOfFailures };
}

/** Does the one in front there keep what comes free from others, until it is enough for itself? */
export function keepsRoom({ limit }: ClaimPart): boolean {
  return limit.kind === LimitKind.CONCURRENCY && limit.units > 1;
}

/** Each limit has a time of its own, however long one may wait at the others. */
function refusesNow(full: FullLimit, askedAt: number, now: number): boolean {
  const until = waitsUntil(full.part, { askedAt });
  return letsNobodyWait(full) || comesTooLate(now + knownWait(full), until);
}

/** At a limit on failures one waits for attempts that are undecided, and never for real failures to pass. */
function letsNobodyWait({ part, answer }: FullLimit): boolean {
  return part.settings.wait === undefined || isFullOfFailures(part, answer);
}

/**
 * Is it no use to wait for this turn? In the last millisecond nobody waits either: when the timer is early, the store
 * says to wait once more, and by then the time is over.
 */
export function comesTooLate(turn: number, until: number): boolean {
  return turn + TIMER_EARLY_MS > until;
}

export function mayWait({ limit, settings }: ClaimPart): boolean {
  return limit.enforced && settings.wait !== undefined;
}

/** The limit as the store hears of it from somebody who waits. */
export function limitWithWait(
  { limit }: ClaimPart,
  { arrivedAt }: Pick<Claim, "arrivedAt">,
  now: number,
): StoreLimit {
  return limit.waitedMs === undefined ? limit : { ...limit, waitedMs: now - arrivedAt };
}

/** Until when one may wait at this limit. */
export function waitsUntil({ settings }: ClaimPart, { askedAt }: Pick<Claim, "askedAt">): number {
  return askedAt + (settings.wait?.upToMs ?? 0);
}

/** Can this limit refuse in any case, however long one would wait? */
export function mayRefuseAtOnce({ limit, settings }: ClaimPart): boolean {
  const isInVain = limit.kind === LimitKind.FAILURES || limit.units > limit.size;
  return limit.enforced && (settings.wait === undefined || isInVain);
}

/** Does one of them do so? */
export function refusesAtOnce(parts: readonly ClaimPart[], checked: Checked): boolean {
  const isInVain = (one: FullLimit) => one.answer.waitMs === NEVER || letsNobodyWait(one);
  return checked.refusedAt !== undefined || findFull(parts, checked).some(isInVain);
}

/** Real failures fill this limit. Only then a time is told: nobody knows how attempts end that still run. */
export function isFullOfFailures(
  { limit }: ClaimPart,
  { room, waitMs }: StoreLimitAnswer,
): boolean {
  return limit.kind === LimitKind.FAILURES && !room && waitMs !== undefined;
}

function refuseVerdict(
  reason: Reason,
  part: ClaimPart,
  waitMs?: StoreLimitAnswer["waitMs"],
): RefuseVerdict {
  return { kind: VerdictKind.REFUSE, reason, part, waitMs };
}

function findFull(parts: readonly ClaimPart[], { limits }: Checked): readonly FullLimit[] {
  const full: FullLimit[] = [];
  parts.forEach((part, at) => {
    const answer = limits[at];
    if (answer?.room === false && part.limit.enforced) full.push({ part, answer });
  });
  return full;
}

interface WithAnswer {
  readonly answer: StoreLimitAnswer | undefined;
}

/** The one that is full for longest, and the first of those that are equally long. */
export function findLongest<Limit extends WithAnswer>(full: readonly Limit[]): Limit | undefined {
  return full.reduce<Limit | undefined>(
    (longest, one) => (isFullForLonger(one, longest) ? one : longest),
    undefined,
  );
}

function isFullForLonger(one: WithAnswer, other: WithAnswer | undefined): boolean {
  return other === undefined || knownWait(one) > knownWait(other);
}

/** 0 when nobody knows how long it takes. */
function knownWait({ answer }: WithAnswer): number {
  return typeof answer?.waitMs === "number" ? answer.waitMs : 0;
}
