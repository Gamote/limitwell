import { sharesLine } from "../claims/caller-in-line.js";
import {
  type Checked,
  type Claim,
  type ClaimPart,
  isNew,
  partAt,
  resize,
} from "../claims/claim.js";
import type { OverrideSwitch } from "../claims/override.js";
import { readSizeAgain } from "../claims/read-sizes.js";
import {
  comesTooLate,
  isFullOfFailures,
  keepsRoom,
  limitWithWait,
  mayWait,
  type WaitVerdict,
  waitsUntil,
} from "../claims/verdict.js";
import { LimitKind } from "../limits/limit.js";
import { MAY_WAIT } from "../limits/settings.js";
import { monotonicMs } from "../platform/clock.js";
import { after, type Cancel, soon } from "../platform/timers.js";
import { Reason } from "../reports/answer.js";
import type { Notices } from "../reports/notices.js";
import { NEVER, type StoreLimitAnswer } from "../stores/store.js";
import type { StoreAccess } from "../stores/store-access.js";
import { FilledLines } from "./filled-lines.js";
import { Line, type Waiter } from "./line.js";
import { Leaving } from "./rounds.js";
import { ShorterWaits, type ShorterWaitsParts } from "./shorter-waits.js";
import { WaitingCallers } from "./waiting-callers.js";

/** So many of one caller may wait at one limit in one process, when the app says nothing. */
const MAY_WAIT_FOR_ONE = MAY_WAIT / 10;
/** After how long a line is looked at whose time nobody knows: the first times, and then always. */
const FIRST_LOOKS_MS = [50, 100, 200] as const;
const LATER_LOOKS_MS = 250;
/** A line at a rate knows its time, but another process may have given something back. */
const LOOK_AT_RATE_MS = 1000;
/** Lines whose time comes within this are looked at together. */
const TOGETHER_MS = 10;
const LINES_IN_ONE_LOOK = 100;
/** So many of a line ask at once at most. The answers let the next ones ask. */
const ASK_AT_ONCE = 100;

export interface LinesParts {
  readonly access: StoreAccess;
  readonly override: OverrideSwitch;
  readonly notices: Notices;
  /** Asks for one who waits, and tells it or the lines what came of it. Never rejects. */
  readonly ask: (waiter: Waiter) => Promise<void>;
  /** Asks what these limits say, which takes nothing. Never rejects. */
  readonly look: ShorterWaitsParts["look"];
}

/**
 * All who wait in this process: one line for each caller at each limit. While somebody stands in a line, somebody of it
 * asks, or a time for the next question is set.
 */
export class Lines {
  readonly #with: LinesParts;
  readonly #lines = new Map<string, Line>();
  /** Who asks right now, by the key of each limit where it may have to wait. */
  readonly #asking = new Map<string, Waiter[]>();
  /** By the name of the limit. */
  readonly #waiting = new Map<string, number>();
  readonly #callers = new WaitingCallers();
  readonly #filled: FilledLines;
  readonly #shorterWaits: ShorterWaits;
  /** When to look at the lines whose time nobody knows. */
  readonly #looks = new Map<Line, number>();
  #nextLook: { readonly at: number; readonly cancel: Cancel } | undefined;
  #isClosed = false;

  constructor(parts: LinesParts) {
    this.#with = parts;
    this.#filled = new FilledLines(parts.notices);
    this.#shorterWaits = new ShorterWaits({
      look: parts.look,
      waitOn: (waiter) => this.#planEnd(waiter),
    });
  }

  countAt(limit: string): number {
    return this.#waiting.get(limit) ?? 0;
  }

  /** Does anybody wait where this one may have to? */
  isAnyAt(parts: readonly ClaimPart[]): boolean {
    if (this.#lines.size === 0) return false;
    return parts.some((part) => mayWait(part) && this.#lines.has(part.limit.key));
  }

  /**
   * Where others wait who come before this one. A new one goes behind those who wait already, unless callers take turns
   * and it stands before all of them. With the `answers` of a look only where there isn't room for them and for this one.
   */
  partAhead(waiter: Waiter, answers?: Checked["limits"]): ClaimPart | undefined {
    const comesNow = isNew(waiter.claim);
    return waiter.claim.parts.find((part, at) => {
      const line = this.#otherLine(waiter, part);
      if (line === undefined || (comesNow ? line.isFirst(waiter) : !line.hasEarlier(waiter)))
        return false;
      const answer = answers?.[at];
      return answer === undefined || !line.hasRoomFor(waiter, answer.left);
    });
  }

  /** The limit where as many of its caller wait already as may. */
  partFullOfCaller({ claim }: Waiter): ClaimPart | undefined {
    return this.#callers.partFull(claim);
  }

  /** This one has looked at limits where others wait, who may not know yet what is free. */
  hearLook(waiter: Waiter, answers: Checked["limits"]): void {
    // Something changed while it looked, and the front of that line asks anew.
    if (waiter.isAnswerOld) return;
    const now = monotonicMs();
    for (const [at, part] of waiter.claim.parts.entries()) {
      const line = this.#otherLine(waiter, part);
      const answer = answers[at];
      if (line === undefined || answer === undefined) continue;
      line.forecast.hear(answer, part.limit, false, now);
      // There may be room for the front, also when there is none for this one.
      line.hearFromBehind({ ...answer, room: true }, now);
      this.#letAsk(line);
    }
  }

  /** Asks for one who stands in no line, or in one of them. */
  async ask(waiter: Waiter): Promise<void> {
    const keys = waiter.claim.parts.filter(mayWait).map(({ limit }) => limit.key);
    waiter.isAnswerOld = false;
    for (const key of keys) {
      const asking = this.#asking.get(key);
      if (asking === undefined) this.#asking.set(key, [waiter]);
      else asking.push(waiter);
    }
    await this.#with.ask(waiter);
    for (const key of keys) {
      const asking = this.#asking.get(key);
      if (asking === undefined) continue;
      // Most questions are answered in the order in which they were asked, so this one is near the beginning. The last
      // one is taken out too: V8 may leave the list in an old table of the `Map`, and with it whoever is in there.
      asking.splice(asking.indexOf(waiter), 1);
      if (asking.length === 0) this.#asking.delete(key);
    }
  }

  /** Others wait there already, so this one goes behind them without asking on its own. */
  joinBehind(waiter: Waiter, part: ClaimPart): void {
    const now = monotonicMs();
    const line = this.#lineFor(part);
    this.#takeNewestSize(line, part);
    const place = line.placeFor(waiter);
    const turn = line.turnBehind(place, part.limit, now);
    if (this.#join(waiter, line, part, { place, turn, now })) this.#letAsk(line);
  }

  /** This one has asked and was told to wait. */
  join(waiter: Waiter, { part, answer }: WaitVerdict): void {
    const now = monotonicMs();
    const line = this.#lineFor(part);
    const { limit } = part;
    waiter.line?.endQuestion(waiter);
    const place = line.placeFor(waiter);
    const isFront = place === 0 || line.front === waiter;
    line.forecast.hear(answer, limit, isFront, now);
    const waitMs = typeof answer.waitMs === "number" ? answer.waitMs : 0;
    const turn = line.turnAfter(now + waitMs, place, limit, now);
    if (waiter.isAnswerOld) line.mustAskAgain = true;
    if (!this.#join(waiter, line, part, { place, turn, now })) return;
    if (line.front === waiter) line.hear(answer, now);
    else line.hearFromBehind(answer, now);
    this.#letAsk(line);
  }

  /** This one has its answer, or its caller has left. */
  leave(waiter: Waiter): void {
    const { line, claim } = waiter;
    waiter.cancelTimeout?.();
    if (claim.isOver) this.#callers.remove(claim);
    if (line === undefined) return;
    const part = line.partAtLine(waiter);
    const wasFront = line.front === waiter;
    const leaving = whyLeaving(claim);
    line.remove(waiter, leaving);
    this.#waiting.set(line.limitName, this.countAt(line.limitName) - 1);
    waiter.line = undefined;
    if (leaving !== Leaving.GAVE_UP && part !== undefined) {
      const answer = claim.lastCheck?.limits[claim.parts.indexOf(part)];
      line.hearAfterEntry(part.limit, answer, monotonicMs());
      soon(() => this.#letAsk(line));
    } else if (wasFront && line.front !== undefined) {
      // It gave up, and the next one may need less.
      soon(() => this.wake(line.key));
    } else this.#keep(line);
  }

  /** Something there has changed, so its front asks anew. */
  wake(key: string): void {
    for (const waiter of this.#asking.get(key) ?? []) waiter.isAnswerOld = true;
    const line = this.#lines.get(key);
    if (line === undefined) return;
    line.stopTimer();
    line.roomAt = 0;
    line.forecast.forget();
    this.#letFrontAsk(line);
  }

  wakeAll(): void {
    soon(() => {
      for (const key of new Set([...this.#lines.keys(), ...this.#asking.keys()])) this.wake(key);
    });
  }

  /** Real failures fill this limit, which is no matter of a moment, so nobody has to ask any more. */
  refuseAll({ limit }: ClaimPart, answer: StoreLimitAnswer): void {
    const line = this.#lines.get(limit.key);
    // When the override lets go, each of them asks for itself.
    if (line === undefined || this.#with.override.current !== undefined) return;
    const { waitMs, fullAgainMs } = answer;
    for (const waiter of [...line.waiters]) {
      const part = line.partAtLine(waiter);
      if (part?.limit.enforced && part.limit.size === limit.size)
        waiter.refuse({ reason: Reason.OVER_LIMIT, part, waitMs, fullAgainMs });
    }
  }

  /** Refuses everybody who waits, and everybody who would have to. */
  close(): void {
    this.#isClosed = true;
    for (const line of [...this.#lines.values()])
      for (const waiter of [...line.waiters]) waiter.refuse({ reason: Reason.CLOSING });
  }

  /** The line at this limit, when this one stands in another or in none, and would have to wait there. */
  #otherLine(waiter: Waiter, part: ClaimPart): Line | undefined {
    const line = this.#lines.get(part.limit.key);
    return line === waiter.line || !mayWait(part) ? undefined : line;
  }

  #lineFor(part: ClaimPart): Line {
    return this.#lines.get(part.limit.key) ?? new Line(part);
  }

  /** Answers false when this one was refused instead. */
  #join(waiter: Waiter, line: Line, part: ClaimPart, at: Joining): boolean {
    const { claim } = waiter;
    if (this.#isClosed || claim.mustNotWait?.()) {
      waiter.refuse({ reason: Reason.CLOSING });
      return false;
    }
    if (waiter.line !== line) {
      const until = waitsUntil(part, claim);
      const turn = line.isSure ? at.turn : undefined;
      const waitMs = turn === undefined ? undefined : Math.ceil(turn - at.now);
      if (turn !== undefined && comesTooLate(turn, until)) {
        waiter.refuse({ reason: Reason.OVER_LIMIT, part, waitMs });
        return false;
      }
      const fullAt = claim.hasWaited ? undefined : this.#partFull(waiter, line, part);
      if (fullAt !== undefined) {
        // Then all who wait here now have got in.
        const lineWaitMs = fullAt === part ? waitMs : undefined;
        waiter.refuse({ reason: Reason.TOO_MANY_WAITING, part: fullAt, waitMs: lineWaitMs });
        return false;
      }
      if (!claim.hasWaited) this.#callers.add(claim);
      this.leave(waiter);
      waiter.line = line;
      claim.hasWaited = true;
      this.#waiting.set(line.limitName, this.countAt(line.limitName) + 1);
      this.#lines.set(line.key, line);
      // Where nobody ever knows a time, such as at open work, there is nothing to judge.
      const isJudgedLater = at.turn !== undefined && !line.isSure;
      line.add(waiter, at.place, isJudgedLater ? until : undefined);
    }
    this.#planEnd(waiter);
    return true;
  }

  /** It waits as long as it may where it stands, or until a shorter time ends at another of its limits. */
  #planEnd(waiter: Waiter): void {
    const { line, claim } = waiter;
    const part = line?.partAtLine(waiter);
    if (line === undefined || part === undefined) return;
    const now = monotonicMs();
    const until = waitsUntil(part, claim);
    const sooner = this.#shorterWaits.nextEnd(waiter, until);
    waiter.cancelTimeout?.();
    waiter.cancelTimeout =
      sooner === undefined
        ? after(until - now, () => this.#giveUp(waiter, line, part))
        : after(sooner - now, () => this.#shorterWaits.end(waiter, sooner));
  }

  /** The limit where as many wait already as may. */
  #partFull(waiter: Waiter, line: Line, part: ClaimPart): ClaimPart | undefined {
    const isLineFull = line.waiters.length >= longestLine(part);
    const isFull =
      isLineFull || this.countAt(line.limitName) >= (part.settings.wait?.total ?? MAY_WAIT);
    if (!isFull || part.wasIn) return this.partFullOfCaller(waiter);
    // Otherwise the lines of others are to blame.
    if (isLineFull) this.#filled.noteRefused(waiter, line, part);
    return part;
  }

  /** There was no room in time. */
  #giveUp(waiter: Waiter, line: Line, part: ClaimPart): void {
    const now = monotonicMs();
    const turn = line.turnFor(waiter, part.limit, now);
    const waitMs = turn === undefined ? undefined : Math.max(1, Math.ceil(turn - now));
    waiter.refuse({ reason: Reason.OVER_LIMIT, part, waitMs });
  }

  /** The newest size of a caller holds for all of its open work that waits. */
  #takeNewestSize(line: Line, { limit }: ClaimPart): void {
    const front = line.front === undefined ? undefined : line.partAtLine(line.front);
    if (limit.kind !== LimitKind.CONCURRENCY || front?.limit.size === limit.size) return;
    for (const waiter of line.waiters) {
      const part = line.partAtLine(waiter);
      if (part !== undefined) resize(part, limit.size);
    }
    this.wake(line.key);
  }

  /** The line knows again when whose turn comes, so it tells those who came meanwhile if that is too late for them. */
  #judge(line: Line): void {
    for (const { waiter, waitMs } of line.takeLate(monotonicMs()))
      waiter.refuse({ reason: Reason.OVER_LIMIT, part: line.partAtLine(waiter), waitMs });
  }

  /** As many from the front ask as there is room for. */
  #letAsk(line: Line): void {
    // Nobody is refused then.
    if (this.#with.override.current !== undefined) line.free = Number.POSITIVE_INFINITY;
    else if (line.mustJudge && line.isSure) this.#judge(line);
    for (const waiter of line.findNext(ASK_AT_ONCE))
      if (waiter.line === line && waiter.asksFor !== line) this.#ask(line, waiter);
    this.#keep(line);
  }

  /** Nobody knows how much is free, so the front finds out. */
  #letFrontAsk(line: Line): void {
    if (line.asking > 0) {
      line.mustAskAgain = true;
      return;
    }
    if (line.front !== undefined) this.#ask(line, line.front);
    this.#keep(line);
  }

  #ask(line: Line, waiter: Waiter): void {
    line.beginQuestion(waiter);
    waiter.asksFor = line;
    line.asking++;
    void this.ask(waiter).finally(() => {
      if (waiter.asksFor === line) waiter.asksFor = undefined;
      line.asking--;
      this.#keep(line);
    });
  }

  /**
   * Does the front keep room from others, and came behind somebody, so that it doesn't know yet what its other limits say?
   * Then it asks, and may have to wait at one of those.
   */
  #isInTheWay(line: Line): boolean {
    const { claim } = line.front ?? {};
    if (claim === undefined || claim.lastCheck !== undefined || claim.parts.length === 1)
      return false;
    const part = partAt(claim, line.key);
    return part !== undefined && keepsRoom(part);
  }

  /** Sees to it that somebody asks, or that a time for the next question is set. */
  #keep(line: Line): void {
    if (line.asking > 0) return;
    if (line.front === undefined) {
      line.stopTimer();
      this.#looks.delete(line);
      if (this.#lines.get(line.key) === line) this.#lines.delete(line.key);
      return;
    }
    if (line.mustAskAgain) {
      line.mustAskAgain = false;
      line.forecast.forget();
      this.#letFrontAsk(line);
      return;
    }
    if (line.cancelTimer !== undefined) return;
    const now = monotonicMs();
    const wait = line.roomAt - now;
    if ((line.roomAt > 0 && wait <= 0) || this.#isInTheWay(line)) {
      this.#letFrontAsk(line);
      return;
    }
    const lookAt = this.#looks.get(line) ?? Number.POSITIVE_INFINITY;
    if (wait > 0 && wait <= LOOK_AT_RATE_MS && line.roomAt < lookAt) {
      this.#looks.delete(line);
      line.cancelTimer = after(wait, () => {
        line.cancelTimer = undefined;
        this.#letFrontAsk(line);
      });
      return;
    }
    if (this.#looks.has(line)) return;
    const pause =
      wait > 0
        ? LOOK_AT_RATE_MS
        : (line.lookAgainMs ?? FIRST_LOOKS_MS[line.looks++] ?? LATER_LOOKS_MS);
    this.#looks.set(line, now + pause);
    this.#planLook(now + pause);
  }

  #planLook(at: number): void {
    if (this.#nextLook !== undefined && this.#nextLook.at <= at) return;
    this.#nextLook?.cancel();
    const cancel = after(at - monotonicMs(), () => this.#look());
    this.#nextLook = { at, cancel };
  }

  /** Looks at every line whose time has come, many in one call. Only those that find room ask. */
  #look(): void {
    this.#with.override.read();
    this.#nextLook = undefined;
    const end = monotonicMs() + TOGETHER_MS;
    const due: Line[] = [];
    let next = Number.POSITIVE_INFINITY;
    for (const [line, at] of this.#looks) {
      if (at <= end) due.push(line);
      else next = Math.min(next, at);
    }
    for (const line of due) this.#looks.delete(line);
    if (this.#looks.size > 0) this.#planLook(next);
    for (let from = 0; from < due.length; from += LINES_IN_ONE_LOOK)
      void this.#lookAt(due.slice(from, from + LINES_IN_ONE_LOOK));
  }

  async #lookAt(lines: readonly Line[]): Promise<void> {
    const now = monotonicMs();
    const limits = lines.map((line) => {
      line.asking++;
      const { front } = line;
      const part = front && line.partAtLine(front);
      if (front === undefined || part === undefined) return line.firstLimit;
      resize(part, readSizeAgain(part) ?? part.limit.size);
      return limitWithWait(part, front.claim, now);
    });
    const answers = await this.#with.access.inspect(limits).catch(() => []);
    for (const [at, line] of lines.entries()) {
      line.asking--;
      this.#hearAnswer(line, answers[at]);
    }
  }

  #hearAnswer(line: Line, answer: StoreLimitAnswer | undefined): void {
    const part = line.front === undefined ? undefined : line.partAtLine(line.front);
    if (part === undefined) this.#keep(line);
    // The store is away, or what the front needs no longer fits at all. It finds out by itself what holds then.
    else if (answer === undefined || answer.waitMs === NEVER) this.#letFrontAsk(line);
    else if (isFullOfFailures(part, answer)) {
      this.refuseAll(part, answer);
      this.#keep(line);
    } else {
      const now = monotonicMs();
      line.forecast.hear(answer, part.limit, true, now);
      line.hear(answer, now);
      line.lookAgainMs = withinBounds(answer.lookAgainMs);
      this.#letAsk(line);
    }
  }
}

/** When a store wants to be asked again. One that says 0 would be asked all the time. */
function withinBounds(lookAgainMs: number | undefined): number | undefined {
  if (lookAgainMs === undefined) return undefined;
  return Math.min(LOOK_AT_RATE_MS, Math.max(FIRST_LOOKS_MS[0], lookAgainMs));
}

function whyLeaving({ isOver, lastCheck }: Claim): Leaving {
  if (!isOver) return Leaving.MOVED;
  return lastCheck?.admitted ? Leaving.GOT_IN : Leaving.GAVE_UP;
}

/** For one caller, or for all of them where they share the limit. */
function longestLine(part: ClaimPart): number {
  const { limit, settings, isEveryone } = part;
  const { perCaller, total } = settings.wait ?? {};
  const share = isEveryone ? MAY_WAIT : MAY_WAIT_FOR_ONE;
  const usual = limit.kind === LimitKind.CONCURRENCY ? Math.max(10, 2 * limit.size) : share;
  if (!sharesLine(part)) return perCaller ?? Math.min(share, usual);
  // Where each customer has a line, `total` is for all of these lines together.
  const own = isEveryone ? total : undefined;
  return own ?? Math.max(perCaller ?? 0, Math.min(share, usual));
}

interface Joining {
  /** Its place in the line. */
  readonly place: number;
  /** When its turn comes, if that is known. */
  readonly turn: number | undefined;
  readonly now: number;
}
