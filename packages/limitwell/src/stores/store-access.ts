import { durationMs } from "../limits/duration.js";
import { LimitKind } from "../limits/limit.js";
import { createAbortController } from "../platform/abort.js";
import { monotonicMs } from "../platform/clock.js";
import { NoticeCode } from "../reports/notice.js";
import type { Notices } from "../reports/notices.js";
import type { CallNumbers } from "./call-numbers.js";
import { Deadlines } from "./deadlines.js";
import {
  NoConnection,
  type Store,
  type StoreAnswer,
  type StoreCall,
  type StoreCheck,
  type StoreFinish,
  type StoreLimit,
  type StoreLimitAnswer,
  type StoreRenew,
} from "./store.js";
import { readGone, readLimitAnswers, readMarks, readStoreAnswer } from "./store-answers.js";
import { StoreDownError } from "./store-down-error.js";
import { StoreUsers } from "./store-users.js";

const DEFAULT_DEADLINE_MS = 500;
/** How long a store that is too slow is left alone, since a busy one needs the rest. */
const LEFT_ALONE_MS = 5000;
/**
 * A lost connection is often there again within milliseconds, and a question without one costs the store nothing. So the
 * first comes at once, and each is twice as far from the next, up to the longest.
 */
const FIRST_WITHOUT_CONNECTION_MS = 10;
const LONGEST_WITHOUT_CONNECTION_MS = 1000;
/** The store counts as away when this many of the last calls failed. */
const FAILURES_UNTIL_AWAY = 5;
const CALLS_REMEMBERED = 10;
/** With one bit for each. */
const ALL_REMEMBERED = 2 ** CALLS_REMEMBERED - 1;

/** A real check finds out whether the store counts again: a replica can still read, and refuses to write. */
const QUESTION: StoreLimit = {
  kind: LimitKind.RATE,
  limiter: "question",
  name: "question",
  key: "question",
  units: 1,
  size: 1,
  microsecondsPerUnit: 1,
  countsForMs: 0,
  groupMs: 0,
  tellFrees: false,
  enforced: true,
  periods: undefined,
  block: undefined,
};

/** No request reached the store, since it is left alone at the moment. */
export class StoreLeftAlone extends StoreDownError {}

type Ask<Said> = (call: StoreCall) => Promise<Said>;

interface Hearing<Said, Answer> {
  readonly read: (said: Said) => Answer;
  /** Hears of a call that missed its deadline once it is over: its answer, or nothing when it failed. */
  readonly whenLate?: ((answer: Answer | undefined) => void) | undefined;
  /** Did the store count something for this answer? Default: it didn't. */
  readonly hasCounted?: ((answer: Answer) => boolean) | undefined;
  /** False when neither an answer nor a failure says anything about the store. Default: true. */
  readonly showsHowItIs?: boolean;
}

export interface StoreAccessParts {
  readonly notices: Notices;
  readonly numbers: CallNumbers;
  /** Every store but `memory()`. Then this process counts by itself meanwhile. */
  readonly canFail: boolean;
  /** The store is left alone from now on. */
  readonly whenAway: () => void;
  /** It answers again. `wasAway` is false when only a few calls had failed. */
  readonly whenBack: (wasAway: boolean) => void;
}

/** The only way to the store. One that can fail gets a deadline, and is left alone for a while when it does. */
export class StoreAccess {
  readonly store: Store;
  readonly canFail: boolean;
  readonly users: StoreUsers;
  /** The longest that a request waits for one answer. */
  readonly deadlineMs: number;
  readonly #parts: StoreAccessParts;
  readonly #deadlines: Deadlines;
  /** The last calls, one bit for each: 1 when it failed. */
  #failed = 0;
  #hasFailed = false;
  /** The first failure since the last answer told no reason, only that no answer came. */
  #beganLate = false;
  /** It gave an error, and wasn't only late. One that is full, or only a replica, still answers what it needn't write. */
  #gaveError = false;
  #isAway = false;
  #leftAloneUntil = 0;
  /** How many questions found it still away since its connection was lost. Absent when it was only too slow. */
  #askedWithoutConnection: number | undefined;
  #lastFailure: unknown;
  #isProbing = false;
  #underWay = 0;
  /** For a store that nobody gives up on. */
  #patientCall: StoreCall | undefined;

  constructor(store: Store, parts: StoreAccessParts) {
    this.store = store;
    this.canFail = parts.canFail;
    this.users = StoreUsers.find(store);
    const { deadline } = store;
    this.deadlineMs =
      deadline === undefined ? DEFAULT_DEADLINE_MS : durationMs(deadline, "The `deadline`");
    this.#deadlines = new Deadlines(this.deadlineMs);
    this.#parts = parts;
  }

  get isAway(): boolean {
    return this.#isAway;
  }

  /** How many calls the store hasn't answered yet, also when nobody waits for them any more. */
  get underWay(): number {
    return this.#underWay;
  }

  /**
   * Asks the store, and reads what it said. Rejects when it fails, is late or is away, and when `read` throws. Only
   * a call that missed its deadline calls `whenLate`.
   */
  call<Said, Answer = Said>(
    ask: Ask<Said>,
    read: (said: Said) => Answer = asItIs,
    { whenLate, hasCounted }: Omit<Hearing<Said, Answer>, "read"> = {},
  ): Promise<Answer> {
    if (!this.canFail) return this.#askPatiently(ask, read);
    if (this.#isAway) {
      this.probe();
      return Promise.reject(new StoreLeftAlone(this.#lastFailure));
    }
    return this.#untilDeadline(ask, { read, whenLate, hasCounted });
  }

  async #askPatiently<Said, Answer>(ask: Ask<Said>, read: (said: Said) => Answer): Promise<Answer> {
    this.#patientCall ??= { signal: createAbortController().signal };
    return read(await ask(this.#patientCall));
  }

  check(
    check: StoreCheck,
    whenLate: (answer: StoreAnswer | undefined) => void,
  ): Promise<StoreAnswer> {
    return this.call(
      (call) => this.store.check(check, call),
      (said) => readStoreAnswer(check.limits, said),
      { whenLate, hasCounted: hasCharged },
    );
  }

  async inspect(limits: readonly StoreLimit[]): Promise<readonly StoreLimitAnswer[]> {
    if (limits.length === 0) return [];
    return this.call(
      (call) => this.store.inspect(limits, call),
      (said) => readLimitAnswers(limits, said),
    );
  }

  finish(finish: StoreFinish): Promise<readonly string[]> {
    return this.call(
      (call) => this.store.finish(finish, call),
      (said) => readMarks(finish.parts, said),
    );
  }

  /**
   * Asks also while the store is left alone, for an end that can't wait. An answer to that doesn't show that the store
   * is well again: one that is full still lets go of what it has.
   */
  finishEvenIfAway(finish: StoreFinish): Promise<readonly string[]> {
    if (!this.#isAway) return this.finish(finish);
    return this.#untilDeadline((call) => this.store.finish(finish, call), {
      read: (said) => readMarks(finish.parts, said),
      showsHowItIs: false,
    });
  }

  renew(renew: StoreRenew, whenLate?: () => void): Promise<readonly number[]> {
    return this.call(
      (call) => this.store.renew(renew, call),
      (said) => readGone(renew.places, said),
      { whenLate },
    );
  }

  /** After a failure: finds out in the background whether the store counts again, so that no request waits for that. */
  probe(): void {
    if (!this.#hasFailed || this.#isProbing || monotonicMs() < this.#leftAloneUntil) return;
    this.#isProbing = true;
    const { numbers } = this.#parts;
    const limits = [QUESTION];
    const check = { process: numbers.process, number: numbers.next(), limits, placeLastsMs: 0 };
    this.#untilDeadline((call) => this.store.check(check, call), {
      read: (said) => readStoreAnswer(limits, said),
      hasCounted: hasCharged,
    })
      .catch((error: unknown) => this.#leaveAlone(error))
      .finally(() => {
        this.#isProbing = false;
      });
  }

  #leaveAlone(error: unknown): void {
    if (this.#askedWithoutConnection !== undefined) this.#askedWithoutConnection++;
    else if (error instanceof NoConnection) this.#askedWithoutConnection = 0;
    this.#leftAloneUntil = monotonicMs() + this.#leftAloneMs();
  }

  #leftAloneMs(): number {
    if (this.#askedWithoutConnection === undefined) return LEFT_ALONE_MS;
    const doubled = FIRST_WITHOUT_CONNECTION_MS * 2 ** this.#askedWithoutConnection;
    return Math.min(doubled, LONGEST_WITHOUT_CONNECTION_MS);
  }

  #untilDeadline<Said, Answer>(
    ask: Ask<Said>,
    { read, whenLate, hasCounted, showsHowItIs = true }: Hearing<Said, Answer>,
  ): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const fail = (error: unknown, isLate = false) => {
        if (showsHowItIs) this.#noteFailure(error, isLate);
        reject(error);
      };
      const deadline = this.#deadlines.start(() => fail(noAnswer(this.deadlineMs), true));
      const whenFailed = (error: unknown) => {
        this.#underWay--;
        if (this.#deadlines.end(deadline)) fail(error);
        else whenLate?.(undefined);
      };
      const whenSaid = (said: Said) => {
        let answer: Answer;
        try {
          answer = read(said);
        } catch (error) {
          return whenFailed(error);
        }
        this.#underWay--;
        if (!this.#deadlines.end(deadline)) return whenLate?.(answer);
        if (showsHowItIs) {
          if (this.#gaveError && !hasCounted?.(answer)) this.probe();
          else this.#noteAnswer();
        }
        resolve(answer);
      };
      this.#underWay++;
      try {
        // A store of an app may answer without a promise.
        Promise.resolve(ask(deadline)).then(whenSaid, whenFailed);
      } catch (error) {
        whenFailed(error);
      }
    });
  }

  #remember(hasFailed: boolean): void {
    this.#failed = ((this.#failed << 1) | Number(hasFailed)) & ALL_REMEMBERED;
  }

  #noteAnswer(): void {
    this.#remember(false);
    if (this.users.mayHaveNotices) void this.users.findNotices();
    if (!this.#hasFailed) return;
    const wasAway = this.#isAway;
    this.#hasFailed = false;
    this.#gaveError = false;
    this.#isAway = false;
    this.#askedWithoutConnection = undefined;
    this.#lastFailure = undefined;
    if (wasAway) this.#failed = 0;
    this.#parts.notices.tell({
      code: NoticeCode.STORE_BACK,
      state: "store",
      message: "the store answers again, so every limit counts there again",
    });
    this.#parts.whenBack(wasAway);
  }

  #noteFailure(error: unknown, isLate: boolean): void {
    this.#remember(true);
    if (!this.#hasFailed) this.#beganLate = isLate;
    this.#hasFailed = true;
    if (!isLate) this.#gaveError = true;
    // That no answer came says less than an error from before.
    if (!isLate || !this.#gaveError) this.#lastFailure = error;
    const failures = countBits(this.#failed);
    const isAway = this.#isAway || error instanceof NoConnection || failures >= FAILURES_UNTIL_AWAY;
    this.#parts.notices.tell(
      {
        code: NoticeCode.STORE_DOWN,
        state: "store",
        // The log could only say that no answer came. It hears the reason as soon as an error names one.
        topic: this.#beganLate && this.#gaveError ? "reason" : "",
        isBrief: !isAway,
        message:
          "the store gave no answer that can be used, so each limit does what its `whenStoreDown` says until it is back",
      },
      { error: this.#lastFailure },
    );
    if (!isAway) return;
    this.users.mayHaveNotices = true;
    // Others may have been on their way when it went. They say nothing new.
    if (this.#isAway) return;
    this.#isAway = true;
    this.#leaveAlone(error);
    this.#parts.whenAway();
  }
}

/** Nothing has thrown here, so a stack trace would only lead into Limitwell. */
function noAnswer(withinMs: number): Error {
  const error = new Error(`No answer within ${withinMs} ms, the \`deadline\` of the store`);
  error.stack = `${error.name}: ${error.message}`;
  return error;
}

function hasCharged({ limits }: StoreAnswer): boolean {
  return limits.some(({ charged }) => charged);
}

function countBits(all: number): number {
  let count = 0;
  for (let left = all; left > 0; left &= left - 1) count++;
  return count;
}

function asItIs<Said, Answer>(said: Said): Answer {
  return said as unknown as Answer;
}
