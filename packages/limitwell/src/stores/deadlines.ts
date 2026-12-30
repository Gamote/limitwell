import { durationMs } from "../limits/duration.js";
import { createAbortController, type PlatformAbortSignal } from "../platform/abort.js";
import { monotonicMs } from "../platform/clock.js";
import { after, type Cancel } from "../platform/timers.js";
import { LinkedList } from "./linked-list.js";
import type { Store, StoreCall } from "./store.js";

const DEFAULT_DEADLINE_MS = 500;

/** The longest that a request waits for one answer of the store. A timer can't wait for much more than some weeks. */
export function readDeadlineMs({ deadline }: Pick<Store, "deadline">): number {
  if (deadline === undefined) return DEFAULT_DEADLINE_MS;
  return durationMs(deadline, "The `deadline`", { longestDays: 1 });
}

/** A timer that is later than this shows that the process stood still, so the store isn't to blame. */
const STALL_MS = 20;
const MORE_TIME_MS = 100;
const MORE_TIME_AT_MOST = 3;

/** One question on its way to the store, which gets this as its call. Few stores look at the signal, so it is made when one does. */
export class Deadline implements StoreCall {
  due: number;
  moreTimes = MORE_TIME_AT_MOST;
  isOver = false;
  list: LinkedList<Deadline> | undefined;
  previous: Deadline | undefined;
  next: Deadline | undefined;
  readonly #whenLate: () => void;
  #abort: ReturnType<typeof createAbortController> | undefined;
  #isLate = false;

  constructor(due: number, whenLate: () => void) {
    this.due = due;
    this.#whenLate = whenLate;
  }

  get signal(): PlatformAbortSignal {
    this.#abort ??= createAbortController();
    if (this.#isLate) this.#abort.abort();
    return this.#abort.signal;
  }

  giveUp(): void {
    this.#isLate = true;
    this.#abort?.abort();
    this.#whenLate();
  }
}

/** Gives every question to the store equally long, with one timer for all of them. */
export class Deadlines {
  readonly #ms: number;
  readonly #waiting = new LinkedList<Deadline>();
  /** Those that got more time. */
  readonly #longer = new LinkedList<Deadline>();
  #cancelTimer: Cancel | undefined;

  constructor(ms: number) {
    this.#ms = ms;
  }

  start(whenLate: () => void): Deadline {
    const deadline = new Deadline(monotonicMs() + this.#ms, whenLate);
    this.#add(deadline, this.#waiting);
    if (this.#cancelTimer === undefined) this.#lookIn(this.#ms);
    return deadline;
  }

  /** The store has answered. False when that came too late. */
  end(deadline: Deadline): boolean {
    if (deadline.isOver) return false;
    deadline.isOver = true;
    deadline.list?.remove(deadline);
    if (this.#nextDue === Number.POSITIVE_INFINITY) this.#stopTimer();
    return true;
  }

  #add(deadline: Deadline, list: LinkedList<Deadline>): void {
    deadline.list = list;
    list.add(deadline);
  }

  get #nextDue(): number {
    const never = Number.POSITIVE_INFINITY;
    return Math.min(this.#waiting.first?.due ?? never, this.#longer.first?.due ?? never);
  }

  #lookIn(ms: number): void {
    this.#cancelTimer = after(ms, () => this.#look());
  }

  /** Or it would keep a program alive that has nothing left to do. */
  #stopTimer(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
  }

  #look(): void {
    this.#cancelTimer = undefined;
    const now = monotonicMs();
    const late: Deadline[] = [];
    for (const deadline of [...takeDue(this.#longer, now), ...takeDue(this.#waiting, now)]) {
      // The process stood still, so the question may not even have been sent.
      if (now - deadline.due > STALL_MS && deadline.moreTimes > 0)
        this.#giveMoreTime(deadline, now);
      else late.push(deadline);
    }
    if (late.length > 0) this.#giveUpSoon(late);
    if (this.#nextDue !== Number.POSITIVE_INFINITY) this.#lookIn(this.#nextDue - now);
  }

  #giveMoreTime(deadline: Deadline, now: number): void {
    deadline.moreTimes--;
    deadline.due = now + Math.min(this.#ms, MORE_TIME_MS);
    this.#add(deadline, this.#longer);
  }

  /** One turn later, since an answer that is here already still counts. */
  #giveUpSoon(late: readonly Deadline[]): void {
    after(0, () => {
      for (const deadline of late) if (this.end(deadline)) deadline.giveUp();
    });
  }
}

/** They stand in the order in which they are due. */
function takeDue(list: LinkedList<Deadline>, now: number): readonly Deadline[] {
  const due: Deadline[] = [];
  for (let first = list.first; first !== undefined && first.due <= now; first = list.first) {
    list.remove(first);
    first.list = undefined;
    due.push(first);
  }
  return due;
}
