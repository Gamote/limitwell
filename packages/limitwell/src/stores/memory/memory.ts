import { correctQuotaSeen, countNow, takeOverBlock, takeOverQuota } from "../../counting/count.js";
import {
  type Counts,
  decideCheck,
  decideFinish,
  decideInspect,
  decidePause,
  decideRenew,
  decideReset,
  type FindCounts,
  type Question,
} from "../../counting/decide.js";
import { LimitError } from "../../limits/limit-error.js";
import { readOptions } from "../../limits/own-options.js";
import { describe } from "../../reports/describe.js";
import {
  NEVER,
  type Store,
  type StoreAnswer,
  type StoreCheck,
  type StoreFinish,
  type StoreLimit,
  type StoreLimitAnswer,
  type StoreNotice,
  type StorePause,
  type StoreRenew,
  type StoreReset,
} from "../store.js";
import { FirstAnswers } from "./first-answers.js";
import { type KeyFrame, LimitCounts } from "./limit-counts.js";

/** How much `memory()` keeps. */
export interface MemoryOptions {
  /**
   * How many callers each limit remembers. Default: 100,000. When it is full, the count that matters least is
   * forgotten, and that is reported.
   */
  maxCallers?: number | undefined;
}

const DEFAULT_MAX_CALLERS = 100_000;
/** Of one limit. */
const FORGET_IN_BACKGROUND = 5000;

/**
 * Keeps the counts in this process, until it ends. Reads the time with `Date.now()` at each request, so the clock
 * of a test framework works.
 */
export function memory(options?: MemoryOptions): Store {
  const own = readOptions(options, ["maxCallers"], "memory()");
  const { maxCallers = DEFAULT_MAX_CALLERS } = own;
  if (typeof maxCallers !== "number" || !Number.isInteger(maxCallers) || maxCallers < 1)
    throw new LimitError(`maxCallers is ${describe(maxCallers)}. Write a whole number, 1 or more`);
  return new MemoryStore(maxCallers);
}

/** Is it one of these? Such a store never fails, so nothing has to stand in for it. */
export function isMemory(store: Store): store is MemoryStore {
  return MemoryStore.isOne(store);
}

/**
 * Has an app put functions of its own in place of these, such as in a test? Then it expects them to be asked. That is read
 * once, when its limits are defined.
 */
export function isChanged(store: MemoryStore): boolean {
  return Object.getOwnPropertyNames(store).some((name) => name in MemoryStore.prototype);
}

export class MemoryStore implements Store {
  readonly name = "memory";
  readonly #maxCallers: number;
  /** By the name of the limiter, and then by that of the limit. */
  readonly #byLimiter = new Map<string, Map<string, LimitCounts>>();
  /** The limiter that asked last. Most apps have only one, so its limits needn't be searched for at every request. */
  #latest: { readonly limiter: string; readonly byLimit: Map<string, LimitCounts> } | undefined;
  readonly #find: FindCounts = (limit) => this.#limitCounts(limit);
  #tell: StoreNotice = () => undefined;
  /** Of pauses and resets. */
  readonly #firstAnswers = new FirstAnswers();

  constructor(maxCallers = DEFAULT_MAX_CALLERS) {
    this.#maxCallers = maxCallers;
  }

  /** By what only its own objects have, since an app may make a store of its own out of one. */
  static isOne(store: object): store is MemoryStore {
    return #byLimiter in store;
  }

  /** Also behind a wrapper that an app has put around it, these are the same counts. */
  keptIn(): ReturnType<NonNullable<Store["keptIn"]>> {
    return { client: this, name: "" };
  }

  onNotice(tell: StoreNotice): void {
    this.#tell = tell;
  }

  async check({ process, number, limits }: StoreCheck): Promise<StoreAnswer> {
    const asked = limits.map((limit) => ({ limit, foundBy: undefined }));
    return this.checkAtOnce({ from: { process }, number, asked, marks: true });
  }

  /** From now on a count of this limit is found by its caller too. `frame` is what the keys have around it. */
  frameKeys(limit: StoreLimit, frame: KeyFrame): void {
    this.#limitCounts(limit).frameKeys(frame);
  }

  /** The same as `check`, without a promise. */
  checkAtOnce(question: Question): StoreAnswer {
    return decideCheck(this.#find, question, Date.now());
  }

  /** For whoever asks about the same limit again and again. They stay the same for as long as this store is there. */
  countsOf(limit: StoreLimit): Counts {
    return this.#limitCounts(limit);
  }

  async finish(finish: StoreFinish): Promise<readonly string[]> {
    return decideFinish(this.#find, finish, Date.now());
  }

  async renew(renew: StoreRenew): Promise<readonly number[]> {
    return decideRenew(this.#find, renew, Date.now());
  }

  async pause(pause: StorePause): Promise<void> {
    if (this.#firstAnswers.find(pause) !== undefined) return;
    decidePause(this.#find, pause, Date.now());
    this.#firstAnswers.keep(pause, true);
  }

  async inspect(limits: readonly StoreLimit[]): Promise<readonly StoreLimitAnswer[]> {
    return decideInspect(this.#find, limits, Date.now());
  }

  async reset(reset: StoreReset): Promise<boolean> {
    const first = this.#firstAnswers.find(reset);
    if (first !== undefined) return first;
    const wasUsed = decideReset(this.#find, reset, Date.now());
    this.#firstAnswers.keep(reset, wasUsed);
    return wasUsed;
  }

  /**
   * What another store has said about a limit with a block, so that this one can go on from there. Its time is judged
   * from when it was asked, so that whoever has waited as long as told isn't kept out here.
   */
  noteBlock(limit: StoreLimit, { room, waitMs }: StoreLimitAnswer, askedAt: number): void {
    if (waitMs === NEVER) return;
    const isOut = !room && waitMs !== undefined;
    if (!isOut && this.#limitCounts(limit).get(limit.key)?.extras?.block === undefined) return;
    const count = countNow(this.#limitCounts(limit).get(limit.key), limit, Date.now());
    const until = isOut ? askedAt + waitMs : undefined;
    this.#limitCounts(limit).put(limit.key, takeOverBlock(count, limit, until));
  }

  /** The same for a quota. */
  noteQuota(limit: StoreLimit, { left, fullAgainMs }: StoreLimitAnswer, askedAt: number): void {
    const counts = this.#limitCounts(limit);
    const seen = { left, endsAbout: askedAt + fullAgainMs };
    counts.put(limit.key, takeOverQuota(counts.get(limit.key), limit, seen, Date.now()));
  }

  /** What was counted for a request in the period of `limit` turned out to be so much more, or less. */
  noteCost(limit: StoreLimit, change: number): void {
    const counts = this.#limitCounts(limit);
    const corrected = correctQuotaSeen(counts.get(limit.key), limit, change, Date.now());
    if (corrected !== undefined) counts.put(limit.key, corrected);
  }

  /** Forgets what is over, some of it each time, so that the memory of a rush goes also when nobody asks any more. */
  forgetOver(): void {
    this.#firstAnswers.forgetOver();
    const now = Date.now();
    for (const byLimit of this.#byLimiter.values())
      for (const counts of byLimit.values()) counts.forgetOver(now, FORGET_IN_BACKGROUND);
  }

  #limitCounts({ limiter, name }: StoreLimit): LimitCounts {
    let latest = this.#latest;
    if (latest?.limiter !== limiter) {
      latest = { limiter, byLimit: this.#limitsFor(limiter) };
      this.#latest = latest;
    }
    const { byLimit } = latest;
    const known = byLimit.get(name);
    if (known !== undefined) return known;
    const counts = new LimitCounts(this.#maxCallers, () => void this.#tellFull(limiter, name));
    byLimit.set(name, counts);
    return counts;
  }

  #limitsFor(limiter: string): Map<string, LimitCounts> {
    const known = this.#byLimiter.get(limiter);
    if (known !== undefined) return known;
    const byLimit = new Map<string, LimitCounts>();
    this.#byLimiter.set(limiter, byLimit);
    return byLimit;
  }

  /** A turn later, since an app that asks again from its log would count in the middle of what is being counted. */
  async #tellFull(limiter: string, limit: string): Promise<void> {
    await undefined;
    this.#tell(
      "the memory store is full and dropped a count that still mattered. Raise maxCallers, or keep the counts in Redis with @limitwell/store-redis",
      { limiter, limit },
    );
  }
}
