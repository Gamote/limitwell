import {
  type Callers,
  type Framework,
  isAttempt,
  type Limiter,
  markBeforeHandler,
  RouteLimits,
} from "@limitwell/http";
import type { ExecutionContext } from "@nestjs/common";
import { findMarks, findUse, givesPromise, type PlacedMark, Use } from "./marks.js";

/** The methods of an app that a limiter has met, each with the limits that it has to pass. */
export class KnownRoutes {
  readonly #limiter: Omit<Limiter, "framework">;
  readonly #everywhere: Callers;
  readonly #describe: Describe;
  /** By the class as well, since several may inherit one method. */
  readonly #routes = new WeakMap<object, WeakMap<object, KnownRoute>>();

  constructor(limiter: Omit<Limiter, "framework">, everywhere: Callers, describe: Describe) {
    this.#limiter = limiter;
    this.#everywhere = everywhere;
    this.#describe = describe;
  }

  find(context: ExecutionContext): KnownRoute {
    return this.findOf(context.getHandler(), context.getClass());
  }

  findOf(method: Method, host: Host): KnownRoute {
    const known = this.#routes.get(method)?.get(host);
    if (known !== undefined) return known;
    const framework = this.#describe(`${host.name}.${method.name}`);
    const route = new KnownRoute({ ...this.#limiter, framework }, this.#everywhere, method, host);
    const ofMethod = this.#routes.get(method) ?? new WeakMap();
    this.#routes.set(method, ofMethod.set(host, route));
    return route;
  }
}

/** What NestJS says of a route with this name. */
type Describe = (routeName: string) => Framework;
type Method = ReturnType<ExecutionContext["getHandler"]>;
type Host = ReturnType<ExecutionContext["getClass"]>;

/** What a field has to pass over a WebSocket, where nobody tells when a guard has refused it. */
export interface OverSocket {
  /** Asked when the field arrives, or a guard that checks a password would let everybody guess. */
  readonly attempts: KnownRoute;
  /** All others, asked only right before the method, or the place of a refused field would not go. */
  readonly others: KnownRoute;
}

/** One method of the app, and what it has to pass. */
export class KnownRoute {
  readonly limiter: Limiter;
  readonly use: Use | undefined;
  /** Those that each of its calls has to pass. */
  readonly limits: RouteLimits;
  /** Those that all fields of a GraphQL operation pass together. */
  readonly shared: readonly string[];
  /** Does it matter when the method has ended, or is something known only right before it runs? */
  readonly needsEnd: boolean;
  readonly givesPromise: boolean;
  readonly #everywhere: Callers;
  readonly #method: Method;
  readonly #host: Host;
  readonly #all: RouteLimits;
  #allShared: RouteLimits | undefined;
  #overSocket: OverSocket | undefined;

  constructor(
    limiter: Limiter,
    everywhere: Callers,
    method: Method,
    host: Host,
    change: (callers: Callers) => Callers = (callers) => callers,
  ) {
    const { adapter } = limiter;
    this.limiter = limiter;
    this.use = findUse(method);
    this.givesPromise = givesPromise(method);
    // Whoever limits every method of a resolver means its operations, and not each field of each thing in an answer.
    const isField = this.use === Use.FIELD;
    const placed = isField ? findMarks(method) : [...findMarks(host), ...findMarks(method)];
    const skipped = placed.findLast((mark) => mark.adapter === adapter && mark.isSkipped);
    const marks = (skipped === undefined ? placed : withoutFartherOut(placed, skipped)).map(
      (mark) => ({ ...mark, callers: change(mark.callers) }),
    );
    const around = isField || skipped !== undefined ? {} : change(everywhere);
    const all = new RouteLimits(adapter, around, marks);
    // What the method says something about holds for each use of it, and the rest for the operation as a whole.
    const isApart = (name: string) =>
      this.use !== Use.OPERATION ||
      all.runWhenCallerLeft ||
      all.named.has(name) ||
      (all.hasCost && adapter.unit(name) !== undefined);
    this.shared = Object.keys(around).filter((name) => !isApart(name));
    this.limits =
      this.shared.length === 0 ? all : new RouteLimits(adapter, pick(around, isApart), marks);
    this.needsEnd = this.use !== Use.ROUTE || all.needsHold || all.all.some(({ isLate }) => isLate);
    this.#everywhere = around;
    this.#method = method;
    this.#host = host;
    this.#all = all;
  }

  get isFree(): boolean {
    return this.#all.all.length === 0;
  }

  /** Those of `shared` with these names. */
  share(names: readonly string[]): RouteLimits {
    const { adapter } = this.limiter;
    if (names.length < this.shared.length)
      return new RouteLimits(
        adapter,
        pick(this.#everywhere, (name) => names.includes(name)),
        [],
      );
    this.#allShared ??= new RouteLimits(
      adapter,
      pick(this.#everywhere, (name) => names.includes(name)),
      [],
    );
    return this.#allShared;
  }

  get overSocket(): OverSocket {
    if (this.#overSocket !== undefined) return this.#overSocket;
    const attempts = new Set(
      this.#all.all.filter((limit) => isAttempt(limit) && !limit.isLate).map(({ name }) => name),
    );
    const change = (change: (callers: Callers) => Callers) =>
      new KnownRoute(this.limiter, this.#everywhere, this.#method, this.#host, change);
    this.#overSocket = {
      attempts: change((callers) => pick(callers, (name) => attempts.has(name))),
      others: change((callers) => askLate(pick(callers, (name) => !attempts.has(name)))),
    };
    return this.#overSocket;
  }

  /** Once the app is ready, for `explain`. */
  tell(): void {
    this.#all.tell(this.limiter.framework.routeName({}));
  }
}

function pick(callers: Callers, isWanted: (name: string) => boolean): Callers {
  return Object.fromEntries(Object.entries(callers).filter(([name]) => isWanted(name)));
}

function askLate(callers: Callers): Callers {
  return Object.fromEntries(
    Object.entries(callers).map(([name, nameCaller]) => [name, markBeforeHandler(nameCaller)]),
  );
}

/** What `@SkipLimits()` leaves of one limiter: the limits that stand beside it, and those farther in. */
function withoutFartherOut(marks: readonly PlacedMark[], skipped: PlacedMark): PlacedMark[] {
  const from = marks.findIndex(({ place }) => place === skipped.place);
  return marks.filter(
    ({ adapter, isSkipped }, i) => adapter !== skipped.adapter || (i >= from && !isSkipped),
  );
}
