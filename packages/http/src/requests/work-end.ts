import { LimitKind } from "limitwell";
import { isAttempt, type RouteLimit } from "../routes/route-limits.js";
import type { AnswerInPieces } from "../web/exchange.js";
import { inBackground } from "../web/in-background.js";
import type { HandlerRun } from "./handler-run.js";
import type { Surroundings } from "./surroundings.js";

/**
 * How long a place stays when nothing is missing but what may never come or be seen: an answer after the caller has left,
 * since many apps answer nobody, or the end of a stream or a handler. A process that has died keeps its places for as long.
 */
const UNSEEN_END_MAY_TAKE_MS = 30_000;

/** Finds the moment from which nothing runs any more that uses what a request holds. */
export class WorkEnd {
  readonly #with: Surroundings;
  readonly #whenEnded: () => void;
  #holdsAttempt = false;
  #holdsOpenWork = false;
  #showsSignal = false;
  #handler: HandlerRun | undefined;
  #isReadingBody = false;
  #unseenEndTimer: NodeJS.Timeout | undefined;
  #isGivenUp = false;
  #hasCome = false;

  constructor(surroundings: Surroundings, whenEnded: () => void) {
    this.#with = surroundings;
    this.#whenEnded = whenEnded;
  }

  /** Absent until it runs. */
  get handler(): HandlerRun | undefined {
    return this.#handler;
  }

  /** No answer came in time, or no end of a stream, and nobody knows whether something still works on it. */
  get isGivenUp(): boolean {
    return this.#isGivenUp;
  }

  get isStreamGivenUp(): boolean {
    return this.#isGivenUp && this.#streams?.mayGoOn === true;
  }

  /**
   * After the hooks that may look at the body on its way, and until it is there. One of them may have checked a password,
   * so an end before this isn't an end within the body.
   */
  set isReadingBody(isReading: boolean) {
    this.#isReadingBody = isReading;
  }

  /** These limits hold something for the request now. */
  add(limits: readonly RouteLimit[]): void {
    this.#holdsAttempt ||= limits.some(isAttempt);
    this.#holdsOpenWork ||= limits.some(({ kind }) => kind === LimitKind.CONCURRENCY);
  }

  /** The app has the signal of the request now. Later it would be too late, since nothing fires any more after the end. */
  showSignal(): void {
    this.#showsSignal ||= this.#with.exchange.showSignal();
  }

  watchHandler(handler: HandlerRun): void {
    this.#handler = handler;
    const { exchange } = this.#with;
    handler.watch(() => {
      exchange.endHandler(handler);
      this.look();
    });
  }

  /** Has it come by now? To be asked whenever something has changed. */
  look(): void {
    // Looking at the connection may find the end by itself.
    if (!this.#with.exchange.isOver || this.#hasCome) return;
    if (!this.#isDone()) {
      if (this.#lacksOnlyUnseenEnd()) this.#waitForUnseenEnd();
      return;
    }
    this.#hasCome = true;
    clearTimeout(this.#unseenEndTimer);
    this.#whenEnded();
  }

  /** The answer is out, or the caller has left. Has everything ended, too, that uses what the request holds? */
  #isDone(): boolean {
    const { exchange } = this.#with;
    const { isAbandoned, isAnswered, isTakenOver, isAwaitedInVain } = exchange;
    if (isAbandoned || this.#isGivenUp) return true;
    if (this.#streams?.areToEnd || this.#streams?.mayGoOn) return false;
    if (this.#handler !== undefined)
      return (
        (isAwaitedInVain && exchange.isWorkedOut) ||
        (this.#handler.hasEnded && !this.#isAnswerToCome(this.#handler))
      );
    // An attempt is judged by its status, which a hook behind the answer may still change. And when it took too long, a
    // hook or a parser may still be checking a password, and nobody sees it end.
    if (isAnswered) return !this.#holdsAttempt || (exchange.isWorkedOut && !exchange.hasTimedOut);
    const bodyBrokeOff = this.#isReadingBody && !exchange.isBodyRead;
    // Over HTTP/2 its reader hears of an end all the same, and goes on.
    if (exchange.runsWhenCallerLeft && !isTakenOver) return bodyBrokeOff && exchange.isRequestGone;
    // A hook may be checking a password. It answers, or it lets the request go on, and either is seen here.
    return bodyBrokeOff || !this.#holdsAttempt;
  }

  /** The handler has ended, and its caller has left. Will the app answer all the same? */
  #isAnswerToCome({ gaveNothing }: HandlerRun): boolean {
    const { isAnswered, isWorkedOut, isTakenOver, isStillToBeAnswered } = this.#with.exchange;
    if (isWorkedOut || isTakenOver) return false;
    return isAnswered || isStillToBeAnswered || !gaveNothing;
  }

  /** Those of the answer, when they are open work that counts, or the app looks at the signal. An attempt is judged by the answer alone. */
  get #streams(): AnswerInPieces | undefined {
    const isAwaited = this.#holdsOpenWork || (this.#showsSignal && !this.#holdsAttempt);
    return isAwaited ? this.#with.exchange.streams : undefined;
  }

  /** Has everything ended that can be seen, or does it wait for an answer that something else has to give? */
  #lacksOnlyUnseenEnd(): boolean {
    const { exchange } = this.#with;
    if (this.#streams?.areToEnd) return false;
    if (this.#handler === undefined) return exchange.isAnswered;
    if (exchange.isHandlerLost) return true;
    const isBrokenOff = exchange.callerLeft || this.#streams?.mayGoOn === true;
    return isBrokenOff && (this.#handler.hasEnded || exchange.isAwaitedInVain);
  }

  #waitForUnseenEnd(): void {
    this.#unseenEndTimer ??= inBackground(UNSEEN_END_MAY_TAKE_MS, () => {
      this.#unseenEndTimer = undefined;
      this.#isGivenUp = this.#lacksOnlyUnseenEnd();
      this.look();
    });
  }
}
