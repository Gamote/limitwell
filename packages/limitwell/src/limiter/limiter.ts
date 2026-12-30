import { HASHED_NAMES, PLAIN_NAMES } from "../callers/caller-key.js";
import type { Charge } from "../claims/charge.js";
import type { Claim, ClaimPart } from "../claims/claim.js";
import { ClaimReader, type NameOptions, type Who } from "../claims/claim-reader.js";
import { CountedBy } from "../claims/counted-by.js";
import { OverrideSwitch } from "../claims/override.js";
import { ClaimCounter, findCharge } from "../deciding/claim-counter.js";
import { type AskOptions, Decider, type MaybeLater } from "../deciding/decider.js";
import { KnownRefusals } from "../deciding/known-refusals.js";
import type { Decided } from "../deciding/pending-claim.js";
import { describeState } from "../deciding/states.js";
import { skip } from "../limits/caller.js";
import { DAY_MS, type Duration, durationInWords, durationMs } from "../limits/duration.js";
import type { LimitSettings } from "../limits/limit.js";
import { hasNames } from "../limits/own-options.js";
import { monotonicMs } from "../platform/clock.js";
import { isOnCloudflareWorkers, isProduction } from "../platform/program.js";
import { ignoreRejection } from "../platform/promises.js";
import { type Cancel, sleep } from "../platform/timers.js";
import type { Allowed, Refused, States } from "../reports/answer.js";
import { NoticeCode } from "../reports/notice.js";
import { type NoticeContent, Notices } from "../reports/notices.js";
import { UnreadAnswers } from "../reports/unread-answers.js";
import { CallNumbers } from "../stores/call-numbers.js";
import { isChanged, isMemory, MemoryStore, memory } from "../stores/memory/memory.js";
import type { StoreLimit, StoreReset } from "../stores/store.js";
import { StoreAccess } from "../stores/store-access.js";
import { StoreDownError } from "../stores/store-down-error.js";
import type { Hear } from "../stores/store-users.js";
import { Lines } from "../waiting/lines.js";
import { GivingBack } from "../work/giving-back.js";
import { HeldWork, type WorkOptions } from "../work/held-work.js";
import { goesOnFromLastSeen, LastSeen } from "../work/last-seen.js";
import { MissedFailures } from "../work/missed-failures.js";
import { Pauses } from "../work/pauses.js";
import { PlaceKeeper } from "../work/place-keeper.js";
import { RunningWorks } from "../work/running-works.js";
import { Unsent } from "../work/unsent.js";
import { Upkeep } from "../work/upkeep.js";
import { type CheckedOptions, DEFAULT_NAME } from "./limits-options.js";
import { whyNotPaused, whyNotReset } from "./why-not-asked.js";

/** How often `close` looks whether all work has ended. */
const LOOK_FOR_THE_END_MS = 20;
/** So long `close` tries at most to tell the store what it couldn't be told before. */
const LAST_ENDS_MS = 2000;
/** After a process stood still, an answer still counts that is so much later than the deadline. */
const ANSWERS_LATER_MS = 1000;

/** A request that has its answer, and its work if it was let in. */
export type Started = { readonly decided: Decided } & (
  | { readonly answer: Allowed<string>; readonly work: HeldWork }
  | { readonly answer: Refused; readonly work: undefined }
);

/** Puts the parts of one limiter together, and does what an app asks for. */
export class Limiter {
  readonly name: string;
  readonly limits: ReadonlyMap<string, LimitSettings>;
  readonly notices: Notices;
  readonly unreadAnswers: UnreadAnswers;
  readonly missedFailures: MissedFailures;
  readonly access: StoreAccess;
  /** Where this process counts while the store is away. The same as `access` for `memory()`, which never is. */
  readonly #local: StoreAccess;
  readonly #reader: ClaimReader;
  readonly #knownRefusals: KnownRefusals | undefined;
  readonly #lastSeen: LastSeen | undefined;
  readonly #runningWorks = new RunningWorks();
  readonly #givingBack: GivingBack;
  readonly #unsent: Unsent;
  readonly #lines: Lines;
  readonly #decider: Decider;
  readonly #pauses: Pauses;
  readonly #numbers = new CallNumbers();
  readonly #upkeep: Upkeep;
  readonly #leaveStore: Cancel;
  #hasBegun = false;
  readonly #countsAloneUnasked: boolean;
  /** What `close` waits for beside work: requests without an answer, or whose work is about to start, and calls to a store. */
  #underWay = 0;
  #closeAt = Number.POSITIVE_INFINITY;
  #closing: Promise<void> | undefined;
  #isClosed = false;

  /** `standIn` counts while the store is away. */
  constructor(
    limits: ReadonlyMap<string, LimitSettings>,
    options: CheckedOptions,
    standIn = new MemoryStore(),
  ) {
    const { name, store = memory(), log, observers, longestWorkMs } = options;
    this.name = name;
    this.limits = limits;
    this.#countsAloneUnasked = options.store === undefined;
    this.notices = new Notices({ limiter: name, isNamed: name !== DEFAULT_NAME }, log, observers);
    // One that only watches refuses nobody, so nobody has to look at its answers.
    const canRefuse = [...limits].filter(([, { logOnly }]) => !logOnly).map(([limit]) => limit);
    this.unreadAnswers = new UnreadAnswers(canRefuse, skip, this.notices);
    this.missedFailures = new MissedFailures(this.notices);
    const wakeAll = () => this.#lines.wakeAll();
    this.access = new StoreAccess(store, {
      notices: this.notices,
      numbers: this.#numbers,
      canFail: !isMemory(store),
      whenAway: wakeAll,
      whenBack: (wasAway) => void this.#upkeep.bringBack(wasAway),
    });
    this.#local = this.access.canFail
      ? new StoreAccess(standIn, {
          notices: this.notices,
          numbers: this.#numbers,
          canFail: false,
          whenAway: wakeAll,
          whenBack: wakeAll,
        })
      : this.access;
    const hasToRemember = this.access.canFail && [...limits.values()].some(goesOnFromLastSeen);
    const lastSeen = hasToRemember
      ? new LastSeen(standIn, this.access.deadlineMs + ANSWERS_LATER_MS)
      : undefined;
    this.#lastSeen = lastSeen;

    const { access, notices } = this;
    const local = this.#local;
    const runningWorks = this.#runningWorks;
    // To ask `memory()` once more costs no more than to remember.
    const knownRefusals = access.canFail ? new KnownRefusals() : undefined;
    this.#knownRefusals = knownRefusals;
    const numbers = this.#numbers;
    const override = new OverrideSwitch(options.override, notices, wakeAll);
    const unsent = new Unsent(access, numbers);
    this.#unsent = unsent;
    const whenFreed = (key: string) => this.#makeRoom(key);
    const givingBack = new GivingBack({ local, numbers, unsent, lastSeen, whenFreed });
    this.#givingBack = givingBack;
    const placeKeeper = new PlaceKeeper({
      access,
      local,
      numbers,
      runningWorks,
      unsent,
      notices,
    });
    const ownMemory = isMemory(store) && !isChanged(store) ? store : undefined;
    const callerNames = ownMemory === undefined ? HASHED_NAMES : PLAIN_NAMES;
    this.#reader = new ClaimReader(name, limits, access, callerNames, notices);
    this.#pauses = new Pauses(access, local, numbers);
    const counter = new ClaimCounter({
      access,
      memory: ownMemory,
      local,
      numbers,
      placeKeeper,
      givingBack,
      unsent,
      knownRefusals,
      lastSeen,
    });
    this.#lines = new Lines({
      access,
      override,
      notices,
      ask: (waiter) => this.#decider.ask(waiter),
      look: (parts) => counter.lookAt(parts),
    });
    const ratesHere = new Map(
      ownMemory &&
        [...this.#reader.plainRates].map(([rate, { limit }]) => [
          rate,
          { limit, counts: ownMemory.countsOf(limit) },
        ]),
    );
    this.#decider = new Decider({
      limiter: name,
      limits,
      reader: this.#reader,
      ratesHere,
      counter,
      givingBack,
      knownRefusals,
      lines: this.#lines,
      override,
      notices,
    });
    this.#upkeep = new Upkeep({
      access,
      runningWorks,
      placeKeeper,
      unsent,
      pauses: this.#pauses,
      unreadAnswers: this.unreadAnswers,
      local,
      longestWorkMs,
    });

    this.#leaveStore = this.#joinStore();
    // Not before the store has let this limiter in: it changes how the counts of its name are found.
    for (const { limit, frame } of this.#reader.ratesForAll) ownMemory?.frameKeys(limit, frame);
    notices.observe((observer) =>
      observer.start?.(name, () => {
        if (this.#isClosed) return [];
        const places = runningWorks.countPlaces();
        return [...limits.keys()].map((limit) => ({
          limit,
          open: places.get(limit) ?? 0,
          waiting: this.#lines.countAt(limit),
        }));
      }),
    );
  }

  /** At once from `memory()` when nobody has to wait, and later otherwise. */
  decide(who: Who, options: AskOptions): MaybeLater<Decided> {
    this.#begin();
    const decided = this.#decider.decide(who, options);
    return decided instanceof Promise ? this.#keepOpen(() => decided) : decided;
  }

  /** The same for what most requests ask. Nothing when this one is more than that. */
  takeOne(who: Who): Allowed<string> | Refused | undefined {
    this.#begin();
    return this.#decider.takeOne(who);
  }

  /** Those that `takeOne` can answer over `memory()`. */
  get plainRates(): ClaimReader["plainRates"] {
    return this.#reader.plainRates;
  }

  wasAsked(limit: string): boolean {
    return this.#decider.wasAsked(limit);
  }

  /** Throws for a unit that no limit counts. */
  checkCost(cost: Readonly<Record<string, unknown>>): void {
    this.#reader.checkUnits(cost);
  }

  /** Decides, and starts the work if it was let in: in one step, so that `close` never comes between the two. */
  start(who: Who, asked: AskOptions, options: () => WorkOptions): Promise<Started> {
    const asking = this.decide(who, asked);
    // What waits here must not lead to the question, which leads to the whole request of a framework.
    return this.#keepOpen(async () => {
      const decided = asking instanceof Promise ? await asking : asking;
      const { claim, answer } = decided;
      if (!answer.ok) return { decided, answer, work: undefined };
      return { decided, answer, work: this.follow(claim, options()) };
    });
  }

  /** The work of a request that was let in. Without a `claim`, nothing that it was charged can change any more. */
  follow(claim: Claim | undefined, options: WorkOptions): HeldWork {
    const charge = claim && findCharge(claim);
    const work = new HeldWork(charge ?? nothingCharged(), options, {
      units: this.#reader.units,
      runningWorks: this.#runningWorks,
      givingBack: this.#givingBack,
      notices: this.notices,
    });
    if (this.#closing !== undefined) void this.#abandonInTime(work);
    return work;
  }

  /** For work that begins while everything ends, and that `close` may no longer see. */
  async #abandonInTime(work: HeldWork): Promise<void> {
    while (!work.isOver && monotonicMs() < this.#closeAt) await sleep(LOOK_FOR_THE_END_MS);
    if (!work.isOver) await work.abandon();
  }

  pause(who: Who, time: Duration): Promise<void> {
    return this.#keepOpen(() => this.#pause(who, time));
  }

  async #pause(who: Who, time: Duration): Promise<void> {
    this.#begin();
    const parts = this.#read(who, { whyNot: whyNotPaused });
    const ms = this.#readPause(time);
    if (ms === undefined) return;
    const pausing = this.#pauses.pause(parts, ms);
    for (const { name } of parts) this.notices.tell(paused(ms), { limit: name });
    await pausing;
    for (const { limit } of parts) this.#knownRefusals?.forget(limit.key);
  }

  async inspect(who: Who): Promise<States<string>> {
    const parts = this.#read(who, { mayNameNone: true });
    const answers = await orStoreDown(this.access.inspect(parts.map(({ limit }) => limit)));
    return Object.fromEntries(
      parts.flatMap(({ name, limit }, at) => {
        const answer = answers[at];
        return answer === undefined ? [] : [[name, describeState(limit, answer)]];
      }),
    );
  }

  reset(who: Who): Promise<boolean> {
    return this.#keepOpen(() => this.#reset(who));
  }

  async #reset(who: Who): Promise<boolean> {
    const parts = this.#read(who, { whyNot: whyNotReset });
    if (parts.length === 0) return false;
    for (const { limit } of parts) this.#pauses.forget(limit.key);
    if (!this.access.canFail) return this.#resetHere(parts);
    const reset = this.#numberReset(parts.map(({ limit }) => limit));
    const inStore = orStoreDown(this.access.call((call) => this.access.store.reset(reset, call)));
    // This process afterwards, since until then the store may still tell it of what is about to go. And also when the
    // store is away, since then the counts of this process are the ones that hold.
    await inStore.catch(() => undefined);
    const wasUsedHere = await this.#resetHere(parts);
    return (await inStore) || wasUsedHere;
  }

  async #resetHere(parts: readonly ClaimPart[]): Promise<boolean> {
    const reset = this.#numberReset(parts.map(({ here }) => here));
    const wasUsed = await this.#local.call((call) => this.#local.store.reset(reset, call));
    for (const part of parts) {
      this.#lastSeen?.forget(part);
      this.#makeRoom(part.limit.key);
    }
    return wasUsed;
  }

  #numberReset(limits: readonly StoreLimit[]): StoreReset {
    return { process: this.#numbers.process, number: this.#numbers.next(), limits };
  }

  /** Called again, the shorter time holds. */
  async close(within: Duration | undefined): Promise<void> {
    const withinMs = durationMs(within, "`within`", { longestDays: 1, mayBeNothing: true });
    this.#closeAt = Math.min(this.#closeAt, monotonicMs() + withinMs);
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#decider.close();
    this.#lines.close();
    // An observer may close it when it hears that work was let in, right before that work begins.
    await undefined;
    while (this.#isBusy() && monotonicMs() < this.#closeAt) await sleep(LOOK_FOR_THE_END_MS);
    this.#upkeep.stop();
    await Promise.all(this.#runningWorks.all().map((work) => work.abandon()));
    await this.#sendLastEnds();
    this.unreadAnswers.close();
    this.#leaveStore();
    this.notices.close();
    this.#isClosed = true;
  }

  /** Else a place whose end is kept would stay taken until it ends by itself, and a cost would stay at its estimate. */
  async #sendLastEnds(): Promise<void> {
    const lastAt = monotonicMs() + LAST_ENDS_MS;
    const isTold = () => this.access.underWay === 0 && this.#unsent.isEmpty;
    const isOver = () => isTold() || monotonicMs() >= Math.min(this.#closeAt, lastAt);
    void this.#unsent.sendUntil(isOver);
    while (!isOver()) await sleep(LOOK_FOR_THE_END_MS);
  }

  /** `close` waits until this has its answer. */
  async #keepOpen<Answer>(ask: () => Promise<Answer>): Promise<Answer> {
    this.#underWay++;
    try {
      return await ask();
    } finally {
      this.#underWay--;
    }
  }

  #isBusy(): boolean {
    return (
      this.#underWay > 0 || this.#runningWorks.first !== undefined || this.#givingBack.underWay > 0
    );
  }

  /** Something was given back there. */
  #makeRoom(key: string): void {
    this.#knownRefusals?.forget(key);
    this.#lines.wake(key);
  }

  /** With the first request, since a framework names its log only after the limits were defined. */
  #begin(): void {
    if (this.#hasBegun) return;
    this.#hasBegun = true;
    this.#upkeep.start();
    if (!this.#countsAloneUnasked) return;
    if (isOnCloudflareWorkers()) this.notices.tell(MEMORY_ON_CLOUDFLARE);
    else if (isProduction()) this.notices.tell(MEMORY_IN_PRODUCTION);
  }

  /** The limits and callers alone, when nothing is asked for. */
  #read(who: Who, options: NameOptions): readonly ClaimPart[] {
    const names = this.#reader.checkNames(who, options);
    return this.#reader.read(who, names, { mayLackCost: () => true }, undefined).parts;
  }

  /** The time comes from the answer of somebody else's API, so it can be anything, and nothing throws. */
  #readPause(time: Duration): number | undefined {
    try {
      return Math.min(durationMs(time, "The pause"), DAY_MS);
    } catch (error) {
      if (hasNames(time)) Object.values(time).forEach(ignoreRejection);
      this.notices.tell(NO_PAUSE, { error });
      return undefined;
    }
  }

  #joinStore(): Cancel {
    const { access, name } = this;
    const hear: Hear = (message, limit) =>
      this.notices.tell({ code: NoticeCode.STORE_FORGETS, topic: message, message }, { limit });
    if (access.canFail)
      this.#local.users.join(name, (_, limit) => {
        // It also keeps what the store said last, and nobody is let in for what it drops of that.
        if (access.isAway) hear(FULL_WHILE_ALONE, limit);
      });
    return access.users.join(name, hear);
  }
}

/** Whatever the store threw, an app can tell this error from all others. */
async function orStoreDown<Answer>(asked: Promise<Answer>): Promise<Answer> {
  try {
    return await asked;
  } catch (error) {
    throw error instanceof StoreDownError ? error : new StoreDownError(error);
  }
}

const MEMORY_IN_PRODUCTION: NoticeContent = {
  code: NoticeCode.MEMORY_IN_PRODUCTION,
  message:
    "the counts are in the memory of this process, so several processes each count alone, and a restart forgets them. Pass a store that they share, such as redis() of @limitwell/store-redis or postgres() of @limitwell/store-postgres, or write `store: memory()` if one process is all there is",
};
const MEMORY_ON_CLOUDFLARE: NoticeContent = {
  code: NoticeCode.MEMORY_IN_PRODUCTION,
  message:
    "Cloudflare Workers runs many copies of an app, and each counts alone, so callers get more than their limit. Use Cloudflare's own limits there: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/",
};
const FULL_WHILE_ALONE =
  "the store is away, and more callers came than this process remembers, so it dropped a count that still mattered";
const NO_PAUSE: NoticeContent = {
  code: NoticeCode.PAUSED,
  topic: "none",
  message: "no pause was made, since its time can't be used",
};

/** For work at which no limit counts, since all of them were skipped or are switched off. */
function nothingCharged(): Charge {
  return {
    number: 0,
    by: CountedBy.PROCESS,
    parts: [],
    mayBeInStore: false,
    isInStoreToo: false,
    isHereToo: false,
    renewal: undefined,
    isLate: false,
    late: undefined,
    whenChargedLate: undefined,
  };
}

function paused(ms: number): NoticeContent {
  return {
    code: NoticeCode.PAUSED,
    message: `nobody gets through for ${durationInWords(ms)}, and then one after the other`,
  };
}
