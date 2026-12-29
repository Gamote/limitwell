import type { HeldOpen, Refused } from "limitwell";
import type { Adapter, AdapterHeld, AdapterOptions, ForHeaders } from "limitwell/adapter";
import type { RouteLimit, RouteLimits } from "../routes/route-limits.js";
import { makeCallerLeftError } from "./caller-left-error.js";
import type { Advice } from "./framework.js";
import { type NamedCallers, nameCallers } from "./named-callers.js";
import { endedByClosing, sayClosing } from "./open-app.js";
import type { Surroundings } from "./surroundings.js";

/** What the core answers where a request may hold something, or wait. */
export type CoreAnswer = AdapterHeld | (Refused & ForHeaders);
/** What it answers everywhere else. It knows nothing more of such a request, unless somebody follows its work. */
export type AskAnswer = Awaited<ReturnType<Adapter["ask"]>>;

const ANSWERED = new Error("The request was answered already");

/** Asks the core about one request, and tells the work that follows when the caller leaves. */
export class Asker {
  /** Such as `GET /things`, for notices. */
  readonly routeName: string;
  readonly #with: Surroundings;
  /** One for each question. */
  readonly #signals: AbortController[] = [];
  /** The question that waits for room now. */
  #waiting: AbortController | undefined;

  constructor(surroundings: Surroundings) {
    this.#with = surroundings;
    this.routeName = surroundings.limiter.framework.routeName(surroundings.request);
  }

  /** `holding` is what the request has from earlier questions. It gives back what others could use when it has to wait, or is refused. */
  async ask(
    asked: readonly RouteLimit[],
    named: NamedCallers,
    holding: readonly HeldOpen<string, string, boolean>[],
  ): Promise<CoreAnswer> {
    const { app, exchange } = this.#with;
    const waiting = new AbortController();
    this.#signals.push(waiting);
    this.#waiting = waiting;
    app.addWaiting(waiting);
    try {
      const answer = await this.#hold(asked, named, {
        signal: waiting.signal,
        noWait: app.isClosing,
        moves: exchange.watchTraffic(),
        holding,
      });
      return endedByClosing(waiting) ? sayClosing(answer) : answer;
    } finally {
      app.removeWaiting(waiting);
      this.#waiting = undefined;
    }
  }

  /** Makes open work of a request that was let in before. */
  follow(letIn: AskAnswer): HeldOpen<string, string, boolean> {
    const following = new AbortController();
    this.#signals.push(following);
    this.tellSignals();
    return letIn.follow({
      signal: following.signal,
      route: this.routeName,
      moves: this.#with.exchange.watchTraffic(),
    });
  }

  /** An attempt that holds no place any more has failed. It counts all the same. */
  async countFailure(limit: RouteLimit): Promise<void> {
    const { signal } = new AbortController();
    const named = nameCallers([limit], this.#with.request, this.#with.counted);
    const attempt = await this.#hold([limit], named, { signal, noWait: () => true });
    if (attempt.ok) await attempt.end({ failed: true });
  }

  /** To be called whenever something of the exchange has changed. */
  tellSignals(): void {
    const { callerLeft, isOver, runsWhenCallerLeft } = this.#with.exchange;
    if (!callerLeft) {
      if (isOver) this.#waiting?.abort(ANSWERED);
    } else if (!runsWhenCallerLeft) {
      // An error is dear to make, and this comes again with each later change.
      if (this.#signals.every(({ signal }) => signal.aborted)) return;
      const reason = makeCallerLeftError("The caller left");
      for (const signal of this.#signals) signal.abort(reason);
    }
  }

  #hold(
    asked: readonly RouteLimit[],
    { who, faults }: NamedCallers,
    {
      signal,
      noWait,
      moves,
      holding,
    }: Pick<AdapterOptions, "signal" | "noWait" | "moves" | "holding">,
  ): Promise<CoreAnswer> {
    const { limiter, request, route } = this.#with;
    const { cost, costFault } = readCost(route, asked, request, limiter.framework.advice);
    return limiter.adapter.hold(who, {
      cost,
      costFault,
      nameless: () => this.#with.address,
      noWait,
      signal,
      route: this.routeName,
      faults,
      moves,
      marked: route.named,
      holding,
    });
  }
}

export function readCost(
  route: RouteLimits,
  asked: readonly RouteLimit[],
  request: object,
  { bodyFirst }: Advice,
): Pick<AdapterOptions, "cost" | "costFault"> {
  if (asked.every(({ unit }) => unit === undefined)) return {};
  try {
    return { cost: route.readCost(request) };
  } catch (error) {
    const isEarly = !asked.some(({ isLate }) => isLate);
    const fault = error ?? new Error("It threw nothing");
    return { costFault: isEarly ? hintAtBody(fault, bodyFirst) : fault };
  }
}

/** On arrival there is no body yet, which is easily forgotten in a function for the cost. */
function hintAtBody(error: unknown, whatToDo: string): Error {
  const said = error instanceof Error ? error.message : String(error);
  return new Error(`${said}. If it reads the body, ${whatToDo}`, { cause: error });
}
