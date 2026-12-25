import { findPlainKey, ignoreCaller } from "../callers/caller-key.js";
import {
  type Checked,
  type Claim,
  type ClaimPart,
  forgetRequest,
  type Holding,
  resize,
  stopEnforcing,
} from "../claims/claim.js";
import type { ClaimReader, ReadOptions, ReadParts, Who } from "../claims/claim-reader.js";
import { CountedBy } from "../claims/counted-by.js";
import { Override, type OverrideSwitch } from "../claims/override.js";
import { readSizeAgain } from "../claims/read-sizes.js";
import {
  judge,
  mayRefuseAtOnce,
  mayWait,
  PASS,
  type RefuseVerdict,
  refusesAtOnce,
  type Verdict,
  VerdictKind,
  type WaitVerdict,
} from "../claims/verdict.js";
import { type Counts, decideRate } from "../counting/decide.js";
import { skip } from "../limits/caller.js";
import { hasPlaces, LimitKind, type LimitSettings } from "../limits/limit.js";
import type { PlatformAbortSignal } from "../platform/abort.js";
import { monotonicMs } from "../platform/clock.js";
import { describeRefused, Reason } from "../reports/answer.js";
import { describeNumber } from "../reports/describe.js";
import { NoticeCode } from "../reports/notice.js";
import type { NoticeContent, Notices } from "../reports/notices.js";
import { Outcome } from "../reports/observer.js";
import type { StoreLimit, StoreLimitAnswer } from "../stores/store.js";
import type { LineRefusal, Waiter } from "../waiting/line.js";
import type { Lines } from "../waiting/lines.js";
import type { GivingBack } from "../work/giving-back.js";
import { type ClaimCounter, createCharge } from "./claim-counter.js";
import {
  type Answer,
  type AnsweredClaim,
  type DecisionAbout,
  describeDecision,
} from "./describe-decision.js";
import type { KnownRefusals } from "./known-refusals.js";
import { type Decided, letClaimIn, PendingClaim, refuseClaim } from "./pending-claim.js";
import { describeState } from "./states.js";

export type MaybeLater<Value> = Value | Promise<Value>;

export interface AskOptions extends ReadOptions {
  /** Aborts when the caller leaves. */
  readonly signal?: PlatformAbortSignal | undefined;
  /** While this says yes, a claim that would have to wait is refused. */
  readonly mustNotWait?: (() => boolean) | undefined;
  /** Has the caller left? Asked when the store has answered, for whoever has no `signal`. */
  readonly hasLeft?: (() => boolean) | undefined;
  /** When the request asked for the first time. Default: now. */
  readonly arrivedAt?: number | undefined;
  /** What the same request holds from earlier questions. It gives that back when it has to wait, or is refused. */
  readonly holding?: Holding | undefined;
  /** Nothing of what it is charged is ever corrected or given back. Only for speed: then `memory()` writes no marks. */
  readonly isFinal?: boolean;
}

/** A rate that is the same for every caller, and its counts. */
export interface RateHere {
  readonly limit: StoreLimit;
  readonly counts: Counts;
}

export interface DeciderParts {
  readonly limiter: string;
  readonly limits: ReadonlyMap<string, LimitSettings>;
  readonly reader: ClaimReader;
  /** Those that `takeOne` can answer, by name. None over another store than `memory()`. */
  readonly ratesHere: ReadonlyMap<string, RateHere>;
  readonly counter: ClaimCounter;
  readonly givingBack: GivingBack;
  /** Absent for `memory()`. */
  readonly knownRefusals: KnownRefusals | undefined;
  readonly lines: Lines;
  readonly override: OverrideSwitch;
  readonly notices: Notices;
}

type Read = Pick<ReadParts, "parts" | "skipped"> & Partial<ReadParts>;

/** Takes each claim from its question to its answer. */
export class Decider {
  readonly #with: DeciderParts;
  /** The limits that no question has named yet. */
  readonly #neverAsked: Set<string>;
  #isClosed = false;

  constructor(parts: DeciderParts) {
    this.#with = parts;
    this.#neverAsked = new Set(parts.limits.keys());
  }

  wasAsked(limit: string): boolean {
    return this.#with.limits.has(limit) && !this.#neverAsked.has(limit);
  }

  #noteAsked(names: readonly string[]): void {
    if (this.#neverAsked.size === 0) return;
    for (const name of names) this.#neverAsked.delete(name);
  }

  /**
   * What most requests ask: one plain rate over `memory()`, and no other limit but skipped ones. Nothing when there is more
   * to it, and then nothing was counted.
   */
  takeOne(who: Who): Answer | undefined {
    const { notices, override, ratesHere } = this.#with;
    if (ratesHere.size === 0) return undefined;
    if (typeof who !== "object" || who === null) return undefined;
    const names = Object.keys(who);
    const name = names.length === 1 ? names[0] : this.#findOnlyAsked(who, names);
    if (name === undefined) return undefined;
    const rate = ratesHere.get(name);
    if (rate === undefined) return undefined;
    const caller = findPlainKey(who[name]);
    if (caller === undefined) return undefined;
    // `override` first, since that function of the app may close this limiter.
    if (override.read() !== undefined || this.#isClosed) return undefined;
    this.#noteAsked(names);
    const { isObserved } = notices;
    const { limit, counts } = rate;
    const state = decideRate(counts, limit, caller, Date.now());
    const { room, waitMs } = state;
    const limits = { [name]: describeState(limit, state) };
    const answer: Answer = room
      ? { ok: true, limits }
      : describeRefused({ reason: Reason.OVER_LIMIT, limit: name, waitMs, limits });
    if (isObserved) {
      const claim = claimOfOne({ name, limit, givenCaller: who[name] }, state);
      const skipped = names.filter((one) => one !== name);
      this.#report({ answer, claim }, describeSkipped(who, skipped));
    }
    return answer;
  }

  /** The limit that is asked when all others are skipped. Nothing when several are asked, or none. */
  #findOnlyAsked(who: Who, names: readonly string[]): string | undefined {
    const { limits } = this.#with;
    let asked: string | undefined;
    for (const name of names) {
      if (who[name] === skip && canBeTaken(limits.get(name))) continue;
      if (asked !== undefined) return undefined;
      asked = name;
    }
    return asked;
  }

  /**
   * At once from `memory()` when nobody has to wait, and later otherwise. Throws for a mistake that the types refuse as
   * well, and for an error that no rule foresees. Never because of the store.
   */
  decide(who: Who, options: AskOptions): MaybeLater<Decided> {
    const askedAt = monotonicMs();
    const { reader } = this.#with;
    const names = reader.checkNames(who, options);
    this.#noteAsked(names);
    const read = this.#read(who, names, options);
    const skipped = describeSkipped(who, read.skipped);
    const decided = this.#answer(openClaim(read, options, askedAt), read.badCostAt, options);
    return decided instanceof Promise
      ? decided.then((later) => this.#conclude(later, skipped))
      : this.#conclude(decided, skipped);
  }

  /** Only who has to wait, or may leave before the store has answered, needs more than its claim. */
  #answer(
    claim: Claim,
    badCostAt: ClaimPart | undefined,
    { signal, isFinal = false }: AskOptions,
  ): MaybeLater<Decided> {
    const { parts } = claim;
    const { counter, knownRefusals, lines } = this.#with;
    if (signal?.aborted) return refuseClaim(claim, { reason: Reason.CALLER_LEFT });
    if (this.#isClosed) return refuseClaim(claim, { reason: Reason.CLOSING });
    if (badCostAt !== undefined)
      return refuseClaim(claim, { reason: Reason.BAD_COST, part: badCostAt });
    if (parts.length === 0) return letClaimIn(claim);
    const known = knownRefusals?.find(parts);
    if (known !== undefined) return refuseClaim(claim, { reason: Reason.OVER_LIMIT, ...known });
    if (lines.isAnyAt(parts)) {
      const waiter = this.#open(claim, signal);
      this.#comeToOthers(waiter);
      return waiter.decided;
    }
    const checked = counter.countAtOnce(claim, !isFinal);
    if (checked !== undefined) return this.#answerChecked(claim, checked, signal);
    if (signal === undefined && !parts.some(mayWait)) return this.#answerLater(claim);
    const waiter = this.#open(claim, signal);
    void lines.ask(waiter);
    return waiter.decided;
  }

  /** For whoever can't leave, at limits where nobody waits. */
  async #answerLater(claim: Claim): Promise<Decided> {
    const checked = await this.#with.counter.count(claim);
    const hasLeft = claim.hasLeft?.() === true;
    if (!hasLeft && !(checked.admitted && this.#isClosed))
      return this.#answerChecked(claim, checked, undefined);
    const takenBack = this.#takeBack(claim, checked);
    if (hasLeft) return refuseClaim(claim, { reason: Reason.CALLER_LEFT });
    // Whoever closes the limiter waits for this one.
    await takenBack;
    return refuseClaim(claim, { reason: Reason.CLOSING });
  }

  #answerChecked(
    claim: Claim,
    checked: Checked,
    signal: PlatformAbortSignal | undefined,
  ): MaybeLater<Decided> {
    const verdict = this.#judge(claim, checked);
    if (verdict.kind === VerdictKind.PASS) return letClaimIn(claim);
    if (verdict.kind === VerdictKind.REFUSE)
      return refuseClaim(claim, this.#readRefusal(claim, verdict));
    const waiter = this.#open(claim, signal);
    if (claim.holding === undefined) this.#with.lines.join(waiter, verdict);
    else this.#askForAll(waiter, claim.holding).catch((error: unknown) => waiter.fail(error));
    return waiter.decided;
  }

  #judge(claim: Claim, checked: Checked): Verdict {
    const verdict = checked.admitted ? PASS : judge(claim, checked, monotonicMs());
    claim.lastCheck = checked;
    return verdict;
  }

  /** For somebody who got room, and has left meanwhile or comes too late. */
  async #takeBack({ parts }: Claim, checked: Checked): Promise<void> {
    if (!checked.admitted) return;
    const charge = createCharge(parts, checked);
    const nothing = () => charge.parts.map((part) => ({ part, cost: 0 }));
    await this.#with.givingBack.giveBack(charge, nothing);
  }

  #conclude(decided: Decided, skipped: DecisionAbout["skipped"]): Decided {
    const { claim, answer } = decided;
    if (!answer.ok && answer.reason !== Reason.CALLER_LEFT) void claim.holding?.giveBack();
    this.#report(decided, skipped);
    forgetRequest(claim);
    return decided;
  }

  /** From now on everything is refused, also what is being asked at this moment. */
  close(): void {
    this.#isClosed = true;
  }

  /** Asks for somebody who waits, or has just come. Never rejects: whoever asked gets the error. */
  async ask(waiter: Waiter): Promise<void> {
    try {
      await this.#ask(waiter);
    } catch (error) {
      waiter.fail(error);
    }
  }

  async #ask(waiter: Waiter): Promise<void> {
    const { claim } = waiter;
    const { counter, lines } = this.#with;
    if (claim.hasWaited && this.#isLetThrough(claim)) return waiter.letIn(false);
    if (lines.partAhead(waiter) !== undefined && (await this.#goesBehind(waiter))) return;
    const checked = await counter.count(claim);
    if (claim.hasLeft?.()) waiter.refuse({ reason: Reason.CALLER_LEFT });
    if (checked.admitted && (claim.isOver || this.#isClosed)) {
      await this.#takeBack(claim, checked);
      waiter.refuse({ reason: Reason.CLOSING });
    }
    if (claim.isOver) return;
    const verdict = this.#judge(claim, checked);
    if (verdict.kind === VerdictKind.WAIT && claim.holding !== undefined)
      return this.#askForAll(waiter, claim.holding);
    if (verdict.kind === VerdictKind.PASS) waiter.letIn(true);
    else this.#tell(waiter, verdict);
  }

  /**
   * Others wait at one of its limits, and it must not take what they wait for. So it only looks, and goes behind them when
   * there isn't room for all. Answers no when it has to ask all the same.
   */
  async #goesBehind(waiter: Waiter): Promise<boolean> {
    const { claim } = waiter;
    const { counter, lines } = this.#with;
    const checked = await counter.look(claim);
    if (claim.isOver) return true;
    lines.hearLook(waiter, checked.limits);
    const ahead = lines.partAhead(waiter, checked.limits);
    // Only a refusal by the store begins a block.
    const mayBeginBlock = claim.parts.some(
      ({ limit }, at) => limit.block !== undefined && checked.limits[at]?.room === false,
    );
    if (ahead === undefined || mayBeginBlock) return false;
    // A new one goes there also when another limit is full now, since that one may have room when it is its turn.
    const mayGoBehind = !claim.hasWaited && !refusesAtOnce(claim.parts, checked);
    const judged = this.#judge(claim, checked);
    const verdict = mayGoBehind ? PASS : judged;
    if (verdict.kind === VerdictKind.REFUSE) this.#tell(waiter, verdict);
    else if (claim.holding !== undefined) await this.#askForAll(waiter, claim.holding);
    else if (verdict.kind === VerdictKind.WAIT) this.#tell(waiter, verdict);
    else {
      lines.joinBehind(waiter, ahead);
      // When it is refused in the end, what was free now says nothing about that.
      if (!claim.isOver) claim.lastCheck = undefined;
    }
    return true;
  }

  /**
   * It has to wait, and what the same request holds would be of no use to anybody meanwhile. So that is given back, and
   * it waits for all of it as one question.
   */
  async #askForAll(waiter: Waiter, holding: Holding): Promise<void> {
    const { claim } = waiter;
    claim.holding = undefined;
    const givenBack = await holding.giveBack();
    if (claim.isOver) return;
    claim.parts = [...givenBack, ...claim.parts];
    // The last answer was about fewer limits.
    claim.lastCheck = undefined;
    return this.#with.lines.ask(waiter);
  }

  /** Tells it, or the lines, what the answers of its limits mean. */
  #tell(waiter: Waiter, verdict: RefuseVerdict | WaitVerdict): void {
    if (verdict.kind === VerdictKind.WAIT) {
      this.#with.lines.join(waiter, verdict);
      return;
    }
    // Before the line, in which it stands itself: another of its limits may be full for longer.
    waiter.refuse(this.#readRefusal(waiter.claim, verdict));
    // When real failures fill a limit, everybody who waits there is refused as well.
    const { fullOfFailures } = verdict;
    if (fullOfFailures !== undefined)
      this.#with.lines.refuseAll(fullOfFailures.part, fullOfFailures.answer);
  }

  #readRefusal(claim: Claim, { reason, part, waitMs }: RefuseVerdict): LineRefusal {
    if (reason === Reason.NEVER_FITS) this.#tellNeverFits(claim, part);
    return { reason, part, waitMs };
  }

  #open(claim: Claim, signal: PlatformAbortSignal | undefined): PendingClaim {
    return new PendingClaim(claim, {
      signal,
      whenOver: (waiter) => this.#with.lines.leave(waiter),
    });
  }

  #read(who: Who, names: readonly string[], options: AskOptions): Read {
    const { reader, override } = this.#with;
    const switched = override.read();
    if (this.#isClosed || switched === Override.OFF) {
      for (const name of names) ignoreCaller(who[name]);
      return { parts: [], skipped: this.#isClosed ? [] : names };
    }
    return reader.read(who, names, options, switched);
  }

  /** Others wait already at one of its limits. */
  #comeToOthers(waiter: Waiter): void {
    const { parts, holding } = waiter.claim;
    const { lines } = this.#with;
    const ahead = lines.partAhead(waiter);
    const fullAt = ahead === undefined ? undefined : lines.partFullOfCaller(waiter);
    // Only a refusal by the store begins a block.
    if (fullAt !== undefined && !parts.some(({ limit }) => limit.block !== undefined))
      lines.joinBehind(waiter, fullAt);
    // It has to wait in any case, so the store isn't asked.
    else if (ahead !== undefined && holding === undefined && !parts.some(mayRefuseAtOnce))
      lines.joinBehind(waiter, ahead);
    else void lines.ask(waiter);
  }

  /** What has changed for somebody who has waited: a size, or the override. */
  #isLetThrough(claim: Claim): boolean {
    for (const part of claim.parts) resize(part, readSizeAgain(part) ?? part.limit.size);
    const switched = this.#with.override.read();
    if (switched === Override.LOG_ONLY) stopEnforcing(claim);
    return switched === Override.OFF;
  }

  #tellNeverFits({ route }: Claim, { name, cost, limit: { size, kind } }: ClaimPart): void {
    // A limit of 0 is meant to let nobody through.
    if (size === 0) return;
    const largest = kind === LimitKind.RATE ? "limit or its burst" : "limit";
    this.#with.notices.tell(
      {
        code: NoticeCode.NEVER_FITS,
        message: `a request costs ${describeNumber(cost)}, and the limit never holds more than ${describeNumber(size)}, so it can't pass, however long it waits. Raise the ${largest}, or lower the cost`,
      },
      { limit: name, route },
    );
  }

  #report(decided: AnsweredClaim, skipped: DecisionAbout["skipped"]): void {
    const { limiter, notices } = this.#with;
    // Nobody hears of it, and only a limit that watches has something to tell the log.
    if (!notices.isObserved && !decided.claim.parts.some(onlyWatches)) return;
    const decision = describeDecision(decided, { limiter, skipped });
    const { route } = decided.claim;
    for (const { name, outcome } of decision.limits)
      if (outcome === Outcome.WOULD_REFUSE) notices.tell(WOULD_REFUSE, { limit: name, route });
    notices.observe((observer) => observer.decision?.(decision));
  }
}

function openClaim(
  { parts, namedBefore = [] }: Read,
  { route, arrivedAt, holding, mustNotWait, hasLeft }: AskOptions,
  askedAt: number,
): Claim {
  return {
    parts,
    namedBefore,
    route,
    arrivedAt: arrivedAt ?? askedAt,
    askedAt,
    holding,
    mustNotWait,
    hasLeft,
    lastCheck: undefined,
    charge: undefined,
    hasWaited: false,
    isOver: false,
    storeMs: 0,
  };
}

function describeSkipped(who: Who, names: readonly string[]): DecisionAbout["skipped"] {
  return names.map((name) => ({ name, who: who[name] }));
}

/** What there is to tell of a claim for one plain rate, which needs nothing else of it. */
function claimOfOne(
  asked: Pick<ClaimPart, "name" | "limit" | "givenCaller">,
  answer: StoreLimitAnswer,
): AnsweredClaim["claim"] {
  return {
    parts: [{ ...asked, cost: 1 }],
    lastCheck: { by: CountedBy.STORE, limits: [answer] },
    route: undefined,
    askedAt: 0,
    hasWaited: false,
    storeMs: 0,
  };
}

function onlyWatches({ limit }: Pick<ClaimPart, "limit">): boolean {
  return !limit.enforced;
}

/** Also a limit that is skipped has to be one that `take` can name. */
function canBeTaken(settings: LimitSettings | undefined): boolean {
  return settings !== undefined && !hasPlaces(settings.kind);
}

const WOULD_REFUSE: NoticeContent = {
  code: NoticeCode.WOULD_REFUSE,
  message: "this limit only watches. If it refused, this request would not have passed",
};
