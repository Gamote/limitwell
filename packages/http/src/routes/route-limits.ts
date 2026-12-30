import { LimitKind, NoticeCode } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import { isAskedBeforeHandler } from "../callers/before-handler.js";
import type { Callers, NameCaller } from "../callers/callers.js";
import type { Cost, Mark } from "./marks.js";
import { readAtOnce } from "./read-at-once.js";
import { RefusedAttempts } from "./refused-attempts.js";

/** One limit that a route has to pass. */
export interface RouteLimit {
  readonly name: string;
  readonly kind: LimitKind;
  readonly nameCaller: NameCaller;
  /** Absent when it counts requests. */
  readonly unit: string | undefined;
  /** Its caller or its cost is known only right before the handler. */
  readonly isLate: boolean;
}

export interface Questions {
  readonly onArrival: readonly RouteLimit[];
  readonly beforeHandler: readonly RouteLimit[];
  /**
   * Those of `beforeHandler` that name their caller by what is known on arrival. That may be the address, so they name it
   * then too: a request has none any more when its body was sent on to another server.
   */
  readonly mayLoseAddress: readonly RouteLimit[];
}

/** So many requests are looked at from the beginning, and from then on one in so many. */
const FIRST = 100;
/** Not 100: where two kinds of request take turns, all of those would be of the same kind. */
const ONE_IN = 101;

/** For a look that costs as much as the check itself, at mistakes that whoever makes them makes with every request. */
class Sample {
  #count = 0;

  isNext(): boolean {
    this.#count += 1;
    return this.#count <= FIRST || this.#count % ONE_IN === 0;
  }
}

/** What a route has to pass, and when. */
export class RouteLimits {
  readonly all: readonly RouteLimit[];
  /** The limits that the route itself names. */
  readonly named: ReadonlySet<string>;
  readonly runWhenCallerLeft: boolean;
  /**
   * The route names a limit on failures itself, as a sign-in does. So an error after its caller left may have stopped the
   * check of a password. With a limit for all routes it stopped a search or an upload, and its caller has done nothing wrong.
   */
  readonly isForAttempts: boolean;
  /** Absent when the route names no limit on failures itself: at all routes together, a 404 or a 403 is nothing special. */
  readonly refusedAttempts: RefusedAttempts | undefined;
  /**
   * Is there anything that has to be given back, or anybody who may have to wait? A cost counts too, unless it is in the
   * last question of the route: a later one that refuses gives it back.
   */
  readonly needsHold: boolean;
  /** Do the limits know the route? Only then they can tell when its handler has ended. */
  readonly isSeen: boolean;
  readonly #adapter: Adapter;
  readonly #costs: readonly Cost[];
  readonly #withBody: Questions;
  readonly #withoutBody: Questions;
  readonly #begunHandlers = new Sample();
  readonly #addresses = new Sample();

  /** `marks` are those of all limiters, and absent for a route that the limits don't know. */
  constructor(adapter: Adapter, scope: Callers, marks?: readonly Mark[]) {
    this.#adapter = adapter;
    const { kinds, unit: readUnit } = adapter;
    const own = marks?.filter((mark) => mark.adapter === adapter) ?? [];
    const named: Callers = Object.assign({}, ...own.map(({ callers }) => callers));
    this.#costs = own.map(({ cost }) => cost).filter((cost) => cost !== undefined);
    const costIsLate = this.#costs.some(isAskedBeforeHandler);
    const callers = own.some(({ isSkipped }) => isSkipped) ? {} : { ...scope, ...named };
    this.all = Object.entries(callers).flatMap(([name, nameCaller]) => {
      const kind = kinds.get(name);
      const unit = readUnit(name);
      const isLate = isAskedBeforeHandler(nameCaller) || (costIsLate && unit !== undefined);
      return kind === undefined ? [] : [{ name, kind, nameCaller, unit, isLate }];
    });
    this.named = new Set(Object.keys(named));
    this.runWhenCallerLeft = marks?.some((mark) => mark.runWhenCallerLeft) ?? false;
    const ofAttempts = this.all.find((limit) => isAttempt(limit) && this.named.has(limit.name));
    this.isForAttempts = ofAttempts !== undefined;
    this.refusedAttempts = ofAttempts && new RefusedAttempts(ofAttempts.name);
    this.isSeen = marks !== undefined;
    this.#withBody = splitByTime(this.all, true);
    this.#withoutBody = splitByTime(this.all, false);
    const { onArrival, beforeHandler } = this.#withoutBody;
    this.needsHold =
      (beforeHandler.length > 0 && onArrival.some(({ unit }) => unit !== undefined)) ||
      this.all.some(({ name }) => adapter.needsHold(name));
  }

  when(bringsBody: boolean): Questions {
    return bringsBody ? this.#withBody : this.#withoutBody;
  }

  /**
   * Are the callers of this request named once more before its handler, to find a sign-in that runs after the check? Where
   * nothing is held that costs as much as the check itself.
   */
  isNamedAgain(): boolean {
    return this.needsHold || this.#begunHandlers.isNext();
  }

  /** Is it looked at whether this request has the right address? */
  isAddressWatched(): boolean {
    return this.#addresses.isNext();
  }

  /** Once the app is ready. Says what the route has to pass, for `explain`, and which of its costs nothing counts. */
  tell(route: string): void {
    const names = this.all.map(({ name }) => name);
    this.#adapter.route(route, names, this.#describeCost());
    this.reportUncounted(route);
  }

  /** For a framework that tells no routes before a request, without one. */
  reportUncounted(route?: string): void {
    const uncounted = this.#findUncounted();
    if (uncounted.size === 0) return;
    const units = [...uncounted].join(" or ");
    this.#adapter.notice({
      code: NoticeCode.NOT_USED,
      ...(route === undefined ? {} : { route }),
      message: `no limit ${route === undefined ? "beside it" : "of this route"} counts ${units}, so that cost does nothing. Add one that does, or leave the cost out`,
    });
  }

  get hasCost(): boolean {
    return this.#costs.length > 0;
  }

  /** Absent when no mark says anything. */
  #describeCost(): string | undefined {
    if (this.#costs.length === 0) return undefined;
    if (this.#costs.some((cost) => typeof cost === "function")) return "what the request says";
    const amounts: Readonly<Record<string, unknown>> = Object.assign({}, ...this.#costs);
    return Object.entries(amounts)
      .map(([unit, amount]) => `${amount} ${unit}`)
      .join(", ");
  }

  /** What a function says is known only with a request, so it is wrong only where nothing counts a unit at all. */
  #findUncounted(): ReadonlySet<string> {
    const units = this.all.flatMap(({ unit }) => unit ?? []);
    const uncounted = this.#costs.flatMap((cost) => {
      if (typeof cost === "function") return units.length > 0 ? [] : ["a unit"];
      return Object.entries(cost)
        .filter(([unit, amount]) => amount !== undefined && !units.includes(unit))
        .map(([unit]) => unit);
    });
    return new Set(uncounted);
  }

  /** What several marks say adds up. Absent when no mark says anything. */
  readCost(request: object): Readonly<Record<string, unknown>> | undefined {
    if (this.#costs.length === 0) return undefined;
    const read = this.#costs.map((cost) =>
      typeof cost === "function" ? readAtOnce(cost(request)) : cost,
    );
    return Object.assign({}, ...read);
  }
}

/** Does it count what may fail? */
export function isAttempt({ kind }: RouteLimit): boolean {
  return kind === LimitKind.FAILURES;
}

/** Does it count until the work has ended? */
export function holdsPlace(limit: RouteLimit): boolean {
  return limit.kind === LimitKind.CONCURRENCY || isAttempt(limit);
}

/**
 * A rate counts what arrives, and any hook may be the one that checks a password, so both are asked on arrival. Open work
 * waits for the body: whoever sends one slowly, or never, would keep others out without causing any work. All open work
 * is one question, or a request would hold one place while it waits for another.
 */
function splitByTime(all: readonly RouteLimit[], bringsBody: boolean): Questions {
  const openWorkIsLate = bringsBody || all.some((limit) => limit.isLate && holdsPlace(limit));
  const waits = ({ isLate, kind }: RouteLimit) =>
    isLate || (openWorkIsLate && kind === LimitKind.CONCURRENCY);
  const beforeHandler = all.filter(waits);
  return {
    onArrival: all.filter((limit) => !waits(limit)),
    beforeHandler,
    mayLoseAddress: beforeHandler.filter(({ nameCaller }) => !isAskedBeforeHandler(nameCaller)),
  };
}
