import { type Held, type HeldOpen, NoticeCode } from "limitwell";
import type { AdapterHeld } from "limitwell/adapter";
import type { SlowBody } from "../node/slow-body.js";
import { holdsPlace, isAttempt, type RouteLimit } from "../routes/route-limits.js";
import { type AskAnswer, Asker, type CoreAnswer } from "./asker.js";
import { hasFailed } from "./has-failed.js";
import type { NamedCallers } from "./named-callers.js";
import type { Surroundings } from "./surroundings.js";
import { reportMissedFailures, reportUnlimitedFailure } from "./unlimited-failure.js";
import type { WorkEnd } from "./work-end.js";

/**
 * What a list of a request begins with, one for all of them. V8 may keep a list that is made on arrival for long after
 * the end of its request, and with it all that is in it.
 */
export const NOTHING_YET: readonly never[] = [];

/** What one request holds at the limits of one limiter, from its arrival until nothing of it runs any more. */
export class OpenWork {
  readonly #with: Surroundings;
  readonly #asker: Asker;
  readonly #end: WorkEnd;
  readonly #asked = new Set<RouteLimit>();
  #held: readonly HeldOpen<string, string, boolean>[] = NOTHING_YET;
  #slowBody: SlowBody | undefined;
  /** The limits on failures, and what holds a place there or has given it back. */
  readonly #attempts = new Map<RouteLimit, AdapterHeld>();
  /** What a hook said about the cost. It holds for limits that are asked later too. */
  #realCost: Readonly<Partial<Record<string, number>>> = {};

  constructor(surroundings: Surroundings, end: WorkEnd) {
    this.#with = surroundings;
    this.#asker = new Asker(surroundings);
    this.#end = end;
    surroundings.exchange.startHolding();
    if (surroundings.route.all.some(isAttempt)) surroundings.exchange.keepSentStatus();
  }

  ask(limits: readonly RouteLimit[], named: NamedCallers): Promise<CoreAnswer> {
    return this.#asker.ask(limits, named, this.#held);
  }

  add(held: AdapterHeld, limits: readonly RouteLimit[]): void {
    this.#hold(held);
    this.#end.add(limits);
    for (const limit of limits) this.#asked.add(limit);
    for (const limit of this.#asked)
      if (isAttempt(limit) && held.holds().includes(limit.name)) this.#attempts.set(limit, held);
  }

  /** It was let in before, and held nothing until now. */
  follow(letIn: AskAnswer): void {
    this.#hold(this.#asker.follow(letIn));
  }

  /** To be called whenever something of the exchange has changed. */
  tellSignals(): void {
    this.#asker.tellSignals();
  }

  /** Before every hook that may look at the body on its way. */
  beginBody(takeAgain: (limits: readonly RouteLimit[]) => Promise<boolean>): void {
    const { exchange } = this.#with;
    if (this.#attempts.size === 0 || !exchange.readsBody) return;
    this.#slowBody = exchange.watchBody({
      giveBack: () => {
        for (const held of new Set(this.#attempts.values())) void held.letGo();
      },
      takeAgain: () => takeAgain(this.#listWithoutPlace()),
    });
  }

  /** Has the request its places again, or did it never give them back? */
  takePlaces(): boolean | Promise<boolean> {
    return this.#slowBody?.end() ?? true;
  }

  describe(): Held | undefined {
    const [first, ...more] = this.#held;
    if (first === undefined) return undefined;
    const signals = this.#held.map(({ signal }) => signal as AbortSignal);
    return {
      ok: true,
      limits: Object.assign({}, ...this.#held.map(({ limits }) => limits)),
      signal: more.length === 0 ? first.signal : AbortSignal.any(signals),
      setCost: (real) => {
        this.#realCost = { ...this.#realCost, ...real };
        for (const held of this.#held) held.setCost(real);
      },
    };
  }

  #hold(held: HeldOpen<string, string, boolean>): void {
    held.setCost(this.#realCost);
    this.#held = [...this.#held, held];
  }

  /** Nothing of the request runs any more. */
  finish(): void {
    this.#slowBody?.stopWatching();
    const failed = this.#hasFailed();
    this.#watchFailed(failed);
    if (failed) this.#countWithoutPlace();
    if (this.#endIsUnseen()) this.#reportUnseenEnd();
    for (const held of this.#held) void held.end({ failed });
    this.#with.exchange.stopHolding();
  }

  /** Was something tried, and did it fail? */
  #hasFailed(): boolean {
    const { limiter, exchange, request, reply, route } = this.#with;
    const wasTried = this.#end.handler !== undefined || exchange.isAnswered;
    if (!wasTried || exchange.wasRefused || !route.all.some(isAttempt)) return false;
    return this.#isUndecided() || exchange.judge(() => hasFailed(limiter, request, reply));
  }

  /** The caller left, and nobody can know how the attempt ended. It counts as a failure, or leaving early would be a way to guess. */
  #isUndecided(): boolean {
    const { exchange, route } = this.#with;
    if (exchange.wasStopped && route.isForAttempts) return true;
    const { handler, isGivenUp } = this.#end;
    if (!exchange.callerLeft || handler === undefined) return false;
    if (isGivenUp && !exchange.isWorkedOut) return true;
    if (exchange.isAnswered || exchange.isUpgrade) return false;
    return handler.hasThrown || handler.mayGoOn || (exchange.isTakenOver && route.isForAttempts);
  }

  /**
   * A `failed` that looks for the wrong answer finds no failure in any refusal of the app. When a caller left, `failed`
   * may never have been asked.
   */
  #watchFailed(failed: boolean): void {
    const { limiter, exchange, request, route } = this.#with;
    const { refusedAttempts } = route;
    if (refusedAttempts === undefined || exchange.callerLeft) return;
    if (exchange.wasRefused || exchange.isRefusedByFramework) return;
    if (refusedAttempts.add(exchange.status, failed))
      reportMissedFailures(limiter, request, refusedAttempts);
  }

  /** Attempts that gave their places back while the body took its time, or while they waited at another limit. */
  #listWithoutPlace(): readonly RouteLimit[] {
    return [...this.#attempts]
      .filter(([{ name }, held]) => !held.holds().includes(name))
      .map(([limit]) => limit);
  }

  #countWithoutPlace(): void {
    const { limiter, exchange, request, route } = this.#with;
    for (const limit of this.#listWithoutPlace()) void this.#asker.countFailure(limit);
    // The notice says that a hook has refused the attempt, and here none is known to have.
    if (this.#isUndecided() || exchange.isRefusedByFramework) return;
    const notAsked = route.all.filter((limit) => !this.#asked.has(limit));
    reportUnlimitedFailure(limiter, request, notAsked);
  }

  /** Does work go on, perhaps, that holds no place any more? */
  #endIsUnseen(): boolean {
    const { limiter, exchange, request, route } = this.#with;
    if (limiter.framework.isNotFound(request) || exchange.isUpgrade) return false;
    if (![...this.#asked].some(holdsPlace)) return false;
    const { handler, isGivenUp, isStreamGivenUp } = this.#end;
    if (!route.isSeen || isStreamGivenUp) return true;
    const mayGoOn = isGivenUp || (handler?.mayGoOn && !exchange.isAnswered);
    return exchange.callerLeft && mayGoOn === true;
  }

  #reportUnseenEnd(): void {
    const { limiter } = this.#with;
    limiter.adapter.notice({
      code: NoticeCode.WORK_END_NOT_SEEN,
      route: this.#asker.routeName,
      message: this.#describeUnseenEnd(),
    });
  }

  #describeUnseenEnd(): string {
    const { exchange, route } = this.#with;
    if (!route.isSeen)
      return "it was added before the plugin, so its place goes when the answer is out. Register the plugin above the route";
    if (this.#end.isStreamGivenUp && !exchange.callerLeft)
      return "its answer was a stream that was never sent, as when an `onSend` hook fails or replaces it, and nobody could see when the work behind it ended, so its place went 30 seconds later. Send the stream that does the work, such as `Readable.from(rows())`, and close it in such a hook: `payload.destroy()`";
    if (this.#end.isStreamGivenUp)
      return "its answer was a stream that broke off, and nobody could see when the work behind it ended, so its place went 30 seconds later. Send the stream that does the work, such as `Readable.from(rows())`. Join streams with `pipeline` of node:stream, not with `pipe`, which leaves the first one open. End a stream that you write into yourself when the caller leaves. Stop the source of a web stream with `protect.held(request).signal`";
    return "its caller left, and nobody could see when its work ended, so its place went at the latest 30 seconds later. Let the handler return a promise that ends with the work, also when something else sends the answer: `await work; return reply`";
  }
}
