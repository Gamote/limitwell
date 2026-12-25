import { hasPlaces, LimitKind } from "../../limits/limit.js";
import { createAbortController } from "../../platform/abort.js";
import { randomId } from "../../platform/random.js";
import {
  NEVER,
  type Store,
  type StoreAnswer,
  type StoreCheck,
  type StoreFinish,
  type StoreLimit,
  type StoreLimitAnswer,
  type StorePause,
  type StoreReset,
} from "../store.js";
import { EndlessCalls } from "./endless-calls.js";
import { expectBetween, expectSame, expectTrue } from "./expect.js";
import { FAR_AWAY, longQuota } from "./limits.js";
import type { Span, TestClock } from "./time.js";

const EVERY_CALL_ENDS =
  ". Every call has to end, also one that nobody waits for any more. A store made with `defineStore()` waits for its `change`";

/** Longer than any test takes. */
const LONG_MS = 600_000;

/** A check with its answer, and what the next `finish` has to say about it. */
export interface Checked extends Span {
  readonly number: number;
  readonly asked: readonly StoreLimit[];
  readonly admitted: boolean;
  /** The answer for the first limit, for the many tests that ask for one only. */
  readonly first: StoreLimitAnswer;
  readonly limits: readonly StoreLimitAnswer[];
  /** The limits that were charged, by their position. A correction changes the units and the mark. */
  charged: readonly {
    readonly position: number;
    readonly limit: StoreLimit;
    readonly mark: string;
  }[];
}

/** A check whose units count from the call that `counted` names. */
export interface Taken extends Checked {
  readonly counted: Span;
}

export interface Finished extends Span {
  readonly number: number;
  readonly work: Checked;
  readonly sent: StoreFinish;
}

export interface Paused extends Span {
  readonly sent: StorePause;
}

export interface Reset {
  readonly sent: StoreReset;
  /** Whether there was anything to forget. */
  readonly found: boolean;
}

export interface PlaceToRenew {
  readonly work: Checked;
  readonly putBack?: boolean;
  /** Default: the first limit of the work. */
  readonly limit?: StoreLimit;
}

/** What one process does with a store: it numbers its calls, and keeps the marks that the store gives it. */
export class StoreProcess {
  readonly #id = randomId();
  readonly #call = { signal: createAbortController().signal };
  readonly #keys: string;
  readonly #clock: TestClock;
  readonly #calls: EndlessCalls;
  readonly store: Store;
  #number = 0;

  /** `keys` stands before every key, so that tests don't meet in one place. */
  constructor(store: Store, keys: string, clock: TestClock, calls = new EndlessCalls()) {
    this.store = store;
    this.#keys = keys;
    this.#clock = clock;
    this.#calls = calls;
  }

  /** Takes the next number from here on, as a process that has run for long. */
  countCallsFrom(number: number): void {
    this.#number = number;
  }

  async check(asked: StoreLimit | readonly StoreLimit[], placeLastsMs = LONG_MS): Promise<Checked> {
    const limits = asList(asked);
    const checked = await this.#check(++this.#number, limits, placeLastsMs);
    expectDecision(checked, limits);
    return checked;
  }

  /** Takes units that count over time: at failures, with an attempt that fails at once. */
  async take(limit: StoreLimit): Promise<Taken> {
    const checked = await this.check(limit);
    const failed = checked.admitted && limit.kind === LimitKind.FAILURES;
    return { ...checked, counted: failed ? await this.finish(checked, limit.units) : checked };
  }

  /** The same check once more, as a client sends it again when its connection broke before the answer. */
  repeatCheck(checked: Checked, placeLastsMs = LONG_MS): Promise<Checked> {
    return this.#check(checked.number, checked.asked, placeLastsMs);
  }

  /** Sends a check for which nobody waits any more. */
  async giveUpCheck(asked: readonly StoreLimit[]): Promise<void> {
    const giveUp = createAbortController();
    const check = this.#request(++this.#number, asked, LONG_MS);
    const answer = this.store.check(check, { signal: giveUp.signal });
    giveUp.abort();
    await this.#ask(
      "check",
      answer.catch(() => {}),
    );
  }

  /**
   * Ends the places of a check, and says what it cost, in the order of its limits. Without a cost a rate or a quota
   * keeps what it was charged, and an attempt didn't fail. Open work gets one too, which no store reads.
   * Again for the same check: corrects it once more.
   */
  finish(work: Checked, ...costs: readonly (number | undefined)[]): Promise<Finished> {
    const parts = work.charged.map(({ position, limit, mark }) => {
      const cost = costs[position] ?? (limit.kind === LimitKind.FAILURES ? 0 : limit.units);
      return { limit: this.#own(limit), mark, cost };
    });
    const number = ++this.#number;
    return this.#finish(work, { process: this.#id, number, check: work.number, parts });
  }

  repeatFinish(finished: Finished): Promise<Finished> {
    return this.#finish(finished.work, finished.sent);
  }

  /** Answers which of them were gone, by their position. */
  renew(places: readonly PlaceToRenew[], placeLastsMs = LONG_MS): Promise<readonly number[]> {
    const sent = places.map(({ work, putBack = false, limit = work.asked[0] }) => {
      expectTrue(limit !== undefined, "A place to renew names no limit");
      return { check: work.number, limit: this.#own(limit as StoreLimit), putBack };
    });
    const renew = { process: this.#id, places: sent, placeLastsMs };
    return this.#ask("renew", this.store.renew(renew, this.#call));
  }

  /** Lets the places of one check live on from this moment. */
  async renewWork(
    work: Checked,
    placeLastsMs: number,
    { putBack = false } = {},
  ): Promise<Span & { isGone: boolean }> {
    const sentAt = this.#clock.now();
    const gone = await this.renew([{ work, putBack }], placeLastsMs);
    return { isGone: gone.length > 0, sentAt, answeredAt: this.#clock.now() };
  }

  async inspectAll(asked: readonly StoreLimit[]): Promise<readonly StoreLimitAnswer[]> {
    const limits = asked.map(this.#own);
    const answers = await this.#ask("inspect", this.store.inspect(limits, this.#call));
    expectAnswers(answers, asked, "inspect");
    for (const [i, { charged }] of answers.entries())
      expectSame(charged, false, `inspect, limit ${i + 1}: \`charged\``);
    return answers;
  }

  async inspect(asked: StoreLimit): Promise<StoreLimitAnswer & Span> {
    const sentAt = this.#clock.now();
    const [answer] = await this.inspectAll([asked]);
    return { ...(answer as StoreLimitAnswer), sentAt, answeredAt: this.#clock.now() };
  }

  async left(limit: StoreLimit): Promise<number> {
    return (await this.inspect({ ...limit, units: 0 })).left;
  }

  /**
   * What the clock of the store says, in milliseconds since 1970. The periods of a quota go by it, and it may differ
   * from that of this computer. A quota tells it: it says how long its period still lasts.
   */
  async readClock(): Promise<Span & { readonly time: number }> {
    const read = await this.check(longQuota(1, { key: `clock-${this.#id}-${this.#number}` }));
    return { ...read, time: FAR_AWAY - read.first.fullAgainMs };
  }

  pause(limit: StoreLimit, ms: number): Promise<Paused> {
    return this.#pause({
      process: this.#id,
      number: ++this.#number,
      limit: this.#own(limit),
      ms,
    });
  }

  /** The same pause once more. When it is for less, it is a second try, and for more, a first one that comes late. */
  repeatPause({ sent }: Paused, ms = sent.ms): Promise<Paused> {
    return this.#pause({ ...sent, ms });
  }

  async reset(...limits: readonly StoreLimit[]): Promise<boolean> {
    return (await this.sendReset(...limits)).found;
  }

  /** A reset that a test wants to send once more. */
  sendReset(...limits: readonly StoreLimit[]): Promise<Reset> {
    return this.#reset({
      process: this.#id,
      number: ++this.#number,
      limits: limits.map(this.#own),
    });
  }

  repeatReset({ sent }: Reset): Promise<Reset> {
    return this.#reset(sent);
  }

  /** What an app should know, if the store can say something. */
  async findNotices(): Promise<unknown> {
    return (await this.#ask("findNotices", this.store.findNotices?.())) ?? [];
  }

  #ask<Answer>(name: keyof Store, call: Answer | Promise<Answer>): Promise<Answer> {
    return this.#calls.expectEnd(name, call, EVERY_CALL_ENDS);
  }

  readonly #own = (limit: StoreLimit): StoreLimit => ({
    ...limit,
    key: `${this.#keys}:${limit.key}`,
  });

  #request(number: number, asked: readonly StoreLimit[], placeLastsMs: number): StoreCheck {
    return { process: this.#id, number, limits: asked.map(this.#own), placeLastsMs };
  }

  async #check(
    number: number,
    asked: readonly StoreLimit[],
    placeLastsMs: number,
  ): Promise<Checked> {
    const sentAt = this.#clock.now();
    const check = this.#request(number, asked, placeLastsMs);
    const answer = await this.#ask("check", this.store.check(check, this.#call));
    const answeredAt = this.#clock.now();
    expectSame(typeof answer?.admitted, "boolean", "check: the type of `admitted`");
    expectAnswers(answer.limits, asked, "check");
    const charged = asked.flatMap((limit, position) => {
      const { charged = false, mark = "" } = answer.limits[position] ?? {};
      return charged ? [{ position, limit, mark }] : [];
    });
    const first = answer.limits[0] as StoreLimitAnswer;
    return {
      number,
      asked,
      admitted: answer.admitted,
      first,
      limits: answer.limits,
      charged,
      sentAt,
      answeredAt,
    };
  }

  async #pause(sent: StorePause): Promise<Paused> {
    const sentAt = this.#clock.now();
    await this.#ask("pause", this.store.pause(sent, this.#call));
    return { sent, sentAt, answeredAt: this.#clock.now() };
  }

  async #reset(sent: StoreReset): Promise<Reset> {
    return { sent, found: await this.#ask("reset", this.store.reset(sent, this.#call)) };
  }

  async #finish(work: Checked, sent: StoreFinish): Promise<Finished> {
    const sentAt = this.#clock.now();
    // The limiter sends no end for work that was charged nowhere.
    const marks =
      sent.parts.length === 0 ? [] : await this.#ask("finish", this.store.finish(sent, this.#call));
    const answeredAt = this.#clock.now();
    expectSame(
      marks.map((mark) => typeof mark),
      sent.parts.map(() => "string"),
      "finish: a mark for each part",
    );
    work.charged = work.charged.map(({ position, limit }, i) => {
      const units = hasPlaces(limit.kind) ? undefined : sent.parts[i]?.cost;
      return { position, limit: { ...limit, units: units ?? limit.units }, mark: marks[i] ?? "" };
    });
    return { number: sent.number, work, sent, sentAt, answeredAt };
  }
}

/** The same work so many times at one moment, spread evenly over the processes. */
export function atOnce<Result>(
  times: number,
  processes: readonly StoreProcess[],
  work: (process: StoreProcess, index: number) => Promise<Result>,
): Promise<Result[]> {
  const works = Array.from({ length: times }, (_, i) => {
    return work(processes[i % processes.length] as StoreProcess, i);
  });
  return Promise.all(works);
}

function asList(asked: StoreLimit | readonly StoreLimit[]): readonly StoreLimit[] {
  return "kind" in asked ? [asked] : asked;
}

/** What is true of every answer, whatever was asked. */
function expectAnswers(
  answers: readonly StoreLimitAnswer[],
  asked: readonly StoreLimit[],
  call: string,
): void {
  expectSame(answers?.length, asked.length, `${call}: how many limits the answer names`);
  for (const [i, limit] of asked.entries()) {
    const answer = answers[i] as StoreLimitAnswer;
    const what = `${call}, limit ${i + 1} of ${asked.length} (${limit.name})`;
    const { room, charged, left, waitMs, fullAgainMs, mark } = answer;
    const types = [typeof room, typeof charged, typeof mark];
    expectSame(
      types,
      ["boolean", "boolean", "string"],
      `${what}: the types of \`room\`, \`charged\` and \`mark\``,
    );
    if (!charged) expectSame(mark, "", `${what}: \`mark\`, where nothing was charged`);
    expectBetween(left, 0, limit.size, `${what}: \`left\``);
    expectTrue(Number.isInteger(left), `${what}: \`left\` is ${left}, and has to be whole`);
    expectBetween(fullAgainMs, 0, Number.MAX_VALUE, `${what}: \`fullAgainMs\``);
    if (limit.kind === LimitKind.CONCURRENCY)
      expectSame(fullAgainMs, 0, `${what}: \`fullAgainMs\``);
    if (room) continue;
    const known = waitMs !== undefined;
    expectTrue(known || hasPlaces(limit.kind), `${what}: has no room, and \`waitMs\` is missing`);
    if (known && waitMs !== NEVER)
      expectBetween(waitMs, Number.MIN_VALUE, Number.MAX_VALUE, `${what}: \`waitMs\``);
  }
}

/** Every limit that is enforced has room, or nothing is charged. */
function expectDecision({ admitted, limits }: StoreAnswer, asked: readonly StoreLimit[]): void {
  const rooms = limits.map(({ room }) => room);
  const enforcedHaveRoom = asked.every(({ enforced }, i) => !enforced || rooms[i]);
  expectSame(
    admitted,
    enforcedHaveRoom,
    `check: \`admitted\`, when \`room\` is [${rooms.join(", ")}]`,
  );
  const allHaveRoom = !rooms.includes(false);
  for (const [i, { enforced, units, name }] of asked.entries()) {
    if (units === 0) continue;
    const expected = admitted && (enforced || allHaveRoom);
    expectSame(limits[i]?.charged, expected, `check, limit ${i + 1} (${name}): \`charged\``);
  }
}
