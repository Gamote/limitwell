/// <reference lib="esnext.disposable" preserve="true" />

import { type Charge, type ChargedPart, type Correction, holdsPlace } from "../claims/charge.js";
import { CountedBy } from "../claims/counted-by.js";
import { durationInWords } from "../limits/duration.js";
import { LimitKind } from "../limits/limit.js";
import { hasNames } from "../limits/own-options.js";
import { countableCost, isUsable } from "../limits/size.js";
import { createAbortController, type PlatformAbortSignal } from "../platform/abort.js";
import { monotonicMs } from "../platform/clock.js";
import type { Cancel } from "../platform/timers.js";
import { describe } from "../reports/describe.js";
import { NoticeCode } from "../reports/notice.js";
import type { NoticeContent, Notices } from "../reports/notices.js";
import type { GivingBack } from "./giving-back.js";
import type { RunningWork, RunningWorks } from "./running-works.js";

export interface WorkOptions {
  readonly signal?: PlatformAbortSignal | undefined;
  readonly route?: string | undefined;
  /** Have bytes moved since the last call? Then the time for the work starts anew. */
  readonly moves?: (() => boolean) | undefined;
  /** When it was let in, by the clock that never goes back. Default: now. */
  readonly startedAt?: number | undefined;
  /** For a request to a framework that holds no place: no observer hears of its end. */
  readonly isEndHidden?: boolean | undefined;
}

export interface WorkSurroundings {
  /** All that its limits count, beside requests. */
  readonly units: ReadonlySet<string>;
  readonly runningWorks: RunningWorks;
  readonly givingBack: GivingBack;
  readonly notices: Notices;
}

/** One piece of work, from the moment it was let in. */
export class HeldWork implements RunningWork {
  readonly charge: Charge;
  readonly #route: string | undefined;
  readonly #isEndHidden: boolean;
  /** Gone with the end of the work, since it leads to the whole request of a framework. */
  #moves: WorkOptions["moves"];
  readonly #with: WorkSurroundings;
  readonly #startedAt: number;
  #movedAt: number;
  readonly #abort = createAbortController();
  /** By the unit. */
  readonly #realCost = new Map<string, number>();
  /** The keys of the limits at which it counts nothing any more, although it goes on. */
  readonly #withoutCharge = new Set<string>();
  isOver = false;
  previous: RunningWork | undefined;
  next: RunningWork | undefined;
  #wasCancelled = false;
  /** What is told to the store about this work goes there one after the other. */
  #told: Promise<void> | undefined;
  readonly #stopListening: Cancel | undefined;

  constructor(
    charge: Charge,
    { signal, route, moves, startedAt = monotonicMs(), isEndHidden = false }: WorkOptions,
    surroundings: WorkSurroundings,
  ) {
    this.charge = charge;
    this.#route = route;
    this.#moves = moves;
    this.#isEndHidden = isEndHidden;
    this.#with = surroundings;
    this.#startedAt = startedAt;
    this.#movedAt = startedAt;
    if (signal) this.#stopListening = passOn(signal, this.#abort);
    surroundings.runningWorks.add(this);
    // Work that the store has let in never hears of one, and a function for each would cost every request.
    if (charge.by !== CountedBy.PROCESS) return;
    // A constant first, for the same reason as in `passOn`.
    const whenChargedLate = () => {
      if (this.isOver || this.#withoutCharge.size > 0) void this.#tell(() => []);
    };
    charge.whenChargedLate = whenChargedLate;
  }

  get holds(): readonly string[] {
    return this.charge.parts.filter(holdsPlace).map(({ name }) => name);
  }

  get signal(): PlatformAbortSignal {
    return this.#abort.signal;
  }

  /** The work has ended. Only the first time counts. */
  end(failed: boolean): Promise<void> {
    return this.#finish((part) => {
      if (part.limit.kind === LimitKind.FAILURES) return failed ? part.limit.units : 0;
      return this.#knownCost(part);
    });
  }

  /** The work was never started: nothing of it counts. */
  cancel(): Promise<void> {
    if (!this.isOver) this.#wasCancelled = true;
    return this.#finish(() => 0);
  }

  /** Ends the places, and keeps what the rates have counted. The work runs on until its end is told. */
  async letGo(): Promise<void> {
    const places = this.charge.parts.filter(holdsPlace);
    if (this.isOver || places.length === 0) return;
    this.charge.parts = this.charge.parts.filter((part) => !holdsPlace(part));
    await this.#tell(() => places.map((part) => ({ part, cost: 0 })));
  }

  /** What it can do without while it waits elsewhere: not the places of open work, no plain rate, and no real cost. */
  get spare(): readonly ChargedPart[] {
    if (this.isOver) return [];
    return this.charge.parts.filter(({ limit, unit }) =>
      unit === undefined
        ? limit.kind === LimitKind.FAILURES
        : limit.kind !== LimitKind.CONCURRENCY && !this.#realCost.has(unit),
    );
  }

  /** Gives that back, and answers with it. The work runs on until its end is told. */
  async giveBackSpare(): Promise<readonly ChargedPart[]> {
    const { spare } = this;
    if (spare.length === 0) return spare;
    for (const { limit } of spare) this.#withoutCharge.add(limit.key);
    this.charge.parts = this.charge.parts.filter((part) => !spare.includes(part));
    await this.#tell(() => spare.map((part) => ({ part, cost: 0 })));
    return spare;
  }

  /** What it really costs, by the unit. After the end of the work it is corrected at once. */
  setCost(real: Readonly<Record<string, unknown>>): void {
    if (!hasNames(real)) {
      const unit = this.charge.parts.map((part) => part.unit).find(Boolean);
      this.#with.notices.tell(noUnit(real, unit), this.#place());
      return;
    }
    for (const [unit, cost] of Object.entries(real)) {
      if (!isUsable(cost)) this.#with.notices.tell(unusableCost(unit, cost), this.#place());
      else if (!this.#with.units.has(unit))
        this.#with.notices.tell(unknownUnit(unit), this.#place());
      else this.#realCost.set(unit, countableCost(cost));
    }
    if (!this.isOver || this.#wasCancelled) return;
    void this.#tell(() =>
      this.charge.parts
        .filter((part) => !holdsPlace(part))
        .map((part) => ({ part, cost: this.#knownCost(part) })),
    );
  }

  aliveAt(now: number, longestWorkMs: number): number {
    if (now - this.#movedAt > longestWorkMs && this.#hasMoved()) this.#movedAt = now;
    return this.#movedAt;
  }

  #hasMoved(): boolean {
    try {
      return this.#moves?.() ?? false;
    } catch (error) {
      this.#with.notices.tell(MOVES_THREW, { ...this.#place(), error });
      return false;
    }
  }

  forget(longestWorkMs: number): void {
    const [limit] = this.holds;
    this.#abort.abort(new Error("The work ran longer than `longestWork`"));
    void this.#finish((part) => (holdsPlace(part) ? part.limit.units : this.#knownCost(part)));
    // Without a place, no more can run now than before.
    if (limit !== undefined)
      this.#with.notices.tell(tooLong(longestWorkMs), { ...this.#place(), limit });
  }

  async abandon(): Promise<void> {
    this.#abort.abort(new Error("The process is shutting down"));
    await this.#finish((part) => (holdsPlace(part) ? part.limit.units : this.#knownCost(part)));
  }

  /** The estimate stands until a real cost is known. */
  #knownCost({ unit, units }: ChargedPart): number {
    return (unit === undefined ? undefined : this.#realCost.get(unit)) ?? units;
  }

  async #finish(readCost: (part: ChargedPart) => number): Promise<void> {
    if (this.isOver) return;
    this.isOver = true;
    this.#stopListening?.();
    this.#moves = undefined;
    const { runningWorks, notices } = this.#with;
    runningWorks.remove(this);
    const heldMs = monotonicMs() - this.#startedAt;
    const limits = this.charge.parts.map(({ name }) => name);
    const corrections = this.charge.parts.map((part) => ({ part, cost: readCost(part) }));
    // The store first: an app that asks again from its observer finds the place free.
    const told = this.#tell(() => corrections);
    if (!this.#isEndHidden) notices.tellEnded(limits, heldMs);
    await told;
  }

  #tell(corrections: () => readonly Correction[]): Promise<void> {
    const { givingBack } = this.#with;
    const told = givingBack.giveBack(this.charge, corrections, this.#told);
    this.#told = told;
    const { late } = this.charge;
    if (late === undefined) return told;
    const readCost = (part: ChargedPart) =>
      this.#wasCancelled || this.#withoutCharge.has(part.limit.key) ? 0 : this.#knownCost(part);
    const readAll = () => late.parts.map((part) => ({ part, cost: readCost(part) }));
    const toldAll = givingBack.giveBack(late, readAll, told);
    this.#told = toldAll;
    return toldAll;
  }

  #place(): { readonly route: string | undefined } {
    return { route: this.#route };
  }
}

/**
 * What aborts the one aborts the other too, until the answer is called. The work doesn't write such a function straight
 * into a field of its own, since V8 makes those in old memory, and there the whole request stays with them.
 */
function passOn(signal: PlatformAbortSignal, to: ReturnType<typeof createAbortController>): Cancel {
  const abort = () => to.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return () => signal.removeEventListener("abort", abort);
}

function unusableCost(unit: string, cost: unknown): NoticeContent {
  return {
    code: NoticeCode.COST_UNUSABLE,
    topic: "real cost",
    message: `the real cost in "${unit}" is ${describe(cost)}, so the estimate stays. Give setCost a number from 0 on`,
  };
}

/** `known` is a unit that one of its limits counts, if there is any. */
function noUnit(cost: unknown, known: string | undefined): NoticeContent {
  const message =
    known === undefined
      ? `setCost was given ${describe(cost)}, and none of these limits counts a unit, so nothing was corrected`
      : `setCost was given ${describe(cost)}, which names no unit, so nothing was corrected. Write the unit beside the number, such as { ${known}: 812 }`;
  return { code: NoticeCode.COST_UNUSABLE, topic: "no unit", message };
}

function unknownUnit(unit: string): NoticeContent {
  return {
    code: NoticeCode.COST_UNUSABLE,
    topic: "unknown unit",
    message: `setCost was given "${unit}", which no limit counts, so nothing was corrected`,
  };
}

const MOVES_THREW: NoticeContent = {
  code: NoticeCode.CALLBACK_FAILED,
  topic: "moves",
  message:
    "nobody could say whether bytes still move, so this work counts as one where nothing moves",
};

function tooLong(longestWorkMs: number): NoticeContent {
  return {
    code: NoticeCode.WORK_TOO_LONG,
    message: `work ran longer than \`longestWork\`, ${durationInWords(longestWorkMs)}. It was told to stop and its place was given back, so more can run now than the limit says. Find out why it didn't end, or set \`longestWork\` to the longest that you allow`,
  };
}
