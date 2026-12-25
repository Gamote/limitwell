import type { Correction } from "../claims/charge.js";
import { CountedBy } from "../claims/counted-by.js";
import { monotonicMs } from "../platform/clock.js";
import { sleep } from "../platform/timers.js";
import type { CallNumbers } from "../stores/call-numbers.js";
import { REMEMBER_CALLS_MS, type StoreFinish } from "../stores/store.js";
import type { StoreAccess } from "../stores/store-access.js";
import { createJob, type FinishJob, takeMarks, toStoreFinish } from "./finish-job.js";
import { LateCalls } from "./late-calls.js";

/**
 * So often something is sent again with the store's next answer, since a connection may break more than once. After that
 * the store doesn't take it, as when it is full, and each further try would cost it a call.
 */
const TRIES = 5;
/**
 * For so many checks at once. A database often has a pool of ten connections, and requests need them too: with eight at
 * once they would wait three times as long when the pool is nearly used up, and nothing would be sent any sooner.
 */
const MOST_AT_ONCE = 4;
/** So long after a try the next one comes when nothing is sent later. */
const LAST_TRIES_EVERY_MS = 100;

/** What is kept for one check. It goes in its order, since a correction needs the mark that the one before was answered with. */
interface UnsentJobs {
  readonly check: number;
  readonly jobs: FinishJob[];
  /** How often it is still sent again before the next upkeep. */
  triesLeft: number;
}

type Send = (finish: StoreFinish) => Promise<readonly string[]>;

/**
 * Tells the store what has ended and what it cost. What a store that is away couldn't be told is kept, and sent when it is
 * back, what has waited longest first.
 */
export class Unsent {
  readonly #access: StoreAccess;
  readonly #numbers: CallNumbers;
  /** By the number of the check. */
  readonly #kept = new Map<number, UnsentJobs>();
  readonly #lateCalls = new LateCalls();
  #sending: Promise<void> | undefined;
  /** While it is sent: all that goes with this time. */
  #queue: UnsentJobs[] | undefined;

  constructor(access: StoreAccess, numbers: CallNumbers) {
    this.#access = access;
    this.#numbers = numbers;
  }

  get isEmpty(): boolean {
    return this.#kept.size === 0;
  }

  add(job: FinishJob): void {
    const { check } = job;
    const known = this.#kept.get(check);
    if (known !== undefined) return void known.jobs.push(job);
    const kept = { check, jobs: [job], triesLeft: TRIES };
    this.#kept.set(check, kept);
    this.#queue?.push(kept);
  }

  /** Sends it now, and keeps it when that fails. */
  async tell(job: FinishJob): Promise<void> {
    if (job.parts.length === 0) return;
    if (this.#kept.has(job.check)) {
      // What came before goes first: a correction needs the mark that the one before was answered with.
      this.add(job);
      return this.send();
    }
    try {
      takeMarks(job, await this.#access.finish(this.#createFinish(job)));
    } catch {
      this.add(job);
    }
  }

  /** A check or a renewal has failed. It may still reach the store, also after an end that is sent from now on. */
  noteLate(check: number): void {
    this.#lateCalls.add(check);
  }

  /**
   * That call is over. The places whose end was sent meanwhile are to end once more, under a new number, since a store
   * does nothing for one that it knows. Answers them.
   */
  repeatEnds(check: number): readonly Correction[] {
    const ended = this.#lateCalls.end(check);
    if (ended.length > 0) this.add(createJob(this.#numbers.next(), check, ended));
    return ended;
  }

  /** For the upkeep: a call that failed or was never answered may have reached the store all the same. */
  repeatUnanswered(): void {
    for (const [check, ended] of this.#lateCalls.takeUnanswered())
      this.add(createJob(this.#numbers.next(), check, ended));
  }

  /** Sends what is kept for one check, also while the store is left alone. Answers whether it is sent. */
  async sendFor(check: number): Promise<boolean> {
    const kept = this.#kept.get(check);
    if (kept === undefined) return true;
    return this.#sendJobs(kept, (finish) => this.#access.finishEvenIfAway(finish));
  }

  /** With `again`, also what the store didn't take the last times. */
  send({ again = false }: { readonly again?: boolean } = {}): Promise<void> {
    if (again) for (const kept of this.#kept.values()) kept.triesLeft = Math.max(1, kept.triesLeft);
    this.#sending ??= this.#sendAll().finally(() => {
      this.#sending = undefined;
      this.#queue = undefined;
    });
    return this.#sending;
  }

  /** For the end of the process: tries all of it again and again, also while the store is left alone. */
  async sendUntil(isOver: () => boolean): Promise<void> {
    while (!isOver()) {
      await Promise.all([...this.#kept.keys()].map((check) => this.sendFor(check)));
      if (!isOver()) await sleep(LAST_TRIES_EVERY_MS);
    }
  }

  /** One first, and several at once for as long as all of them arrive. */
  async #sendAll(): Promise<void> {
    const queue = [...this.#kept.values()].filter(({ triesLeft }) => triesLeft > 0);
    this.#queue = queue;
    let atOnce = 1;
    for (let next = 0; next < queue.length; ) {
      const group = queue.slice(next, next + atOnce);
      next += group.length;
      const areSent = await Promise.all(
        group.map((kept) => this.#sendJobs(kept, (finish) => this.#access.finish(finish))),
      );
      if (this.#access.isAway) return;
      for (const kept of group) kept.triesLeft--;
      atOnce = areSent.every(Boolean) ? MOST_AT_ONCE : 1;
    }
  }

  async #sendJobs(kept: UnsentJobs, send: Send): Promise<boolean> {
    const { check, jobs } = kept;
    for (let next = jobs[0]; next !== undefined; next = jobs[0]) {
      if (!this.#isTooOld(next) && !(await this.#sendOne(next, send))) return false;
      // Another call may have sent it meanwhile, which a store takes for the same one.
      if (jobs[0] === next) jobs.shift();
    }
    if (this.#kept.get(check) === kept) this.#kept.delete(check);
    return true;
  }

  /** A store that has forgotten the call would count it once more. It may be on its way until the deadline. */
  #isTooOld({ createdAt }: FinishJob): boolean {
    return monotonicMs() + this.#access.deadlineMs - createdAt >= REMEMBER_CALLS_MS;
  }

  async #sendOne(job: FinishJob, send: Send): Promise<boolean> {
    try {
      takeMarks(job, await send(this.#createFinish(job)));
      return true;
    } catch {
      return false;
    }
  }

  #createFinish(job: FinishJob): StoreFinish {
    this.#lateCalls.noteEnds(job);
    return toStoreFinish(this.#numbers.process, job, CountedBy.STORE);
  }
}
