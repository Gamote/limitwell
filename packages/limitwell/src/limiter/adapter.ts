import { isEveryone } from "../callers/caller-key.js";
import type { Claim, ClaimPart } from "../claims/claim.js";
import type { Who } from "../claims/claim-reader.js";
import type { AskOptions } from "../deciding/decider.js";
import { skip } from "../limits/caller.js";
import { Every } from "../limits/choices.js";
import { DAY_MS } from "../limits/duration.js";
import { hasPlaces, type LimitKind } from "../limits/limit.js";
import { readOptions } from "../limits/own-options.js";
import type { PlatformAbortSignal } from "../platform/abort.js";
import { monotonicMs } from "../platform/clock.js";
import type { Allowed, Refused, States } from "../reports/answer.js";
import type { Notice } from "../reports/notice.js";
import type { HeldWork } from "../work/held-work.js";
import type { ExplainedRoute } from "./explain.js";
import { describeOpen } from "./held.js";
import type { Limiter, Started } from "./limiter.js";
import type { HeldOpen } from "./limits.js";

/** For the headers of an answer: how much is left of a rate or a quota, and when all of it is there again. */
export interface RateState {
  readonly name: string;
  readonly size: number;
  readonly left: number;
  readonly fullAgainMs: number;
}

/** What a rate or a quota allows, and what is left of it, for the headers of an answer. */
export interface Policy {
  readonly name: string;
  /** The number of the limit in its period. With a `burst` that is not the `size` that it holds at once. */
  readonly most: number;
  /** The period of a rate. For a quota a day, a week, or the length of this month or year. */
  readonly windowMs: number;
  /** False for a month and a year, which aren't always equally long. */
  readonly isSteady: boolean;
  /** Absent when the store gave no answer, like `fullAgainMs`. */
  readonly left?: number;
  /** When all of it is there again. In a block that is its end. */
  readonly fullAgainMs?: number;
}

/** What a framework knows about a request. */
export interface AdapterOptions {
  /** Without it, each unit counts 1. */
  readonly cost?: Readonly<Record<string, unknown>> | undefined;
  /** What the function for the cost threw. */
  readonly costFault?: unknown;
  /** Who is counted where a caller is missing: the address. Asked only then. Without it, all of them together. */
  readonly nameless?: (() => unknown) | undefined;
  /** While this says yes, a request that would have to wait is refused with `CLOSING`. */
  readonly noWait?: (() => boolean) | undefined;
  /** Aborts when the caller leaves. */
  readonly signal: PlatformAbortSignal;
  /** Named in every notice about this request. */
  readonly route: string;
  /** What a function threw instead of naming the caller, by the limit's name. */
  readonly faults?: Readonly<Record<string, unknown>> | undefined;
  /** Have bytes moved since the last call, while the request or its answer is on its way? Then the time for the work starts anew. */
  readonly moves?: (() => boolean) | undefined;
  /** The limits that this route names itself. One that counts a unit is reported when the cost is missing. */
  readonly marked?: ReadonlySet<string> | undefined;
  /**
   * What `hold` has given the same request for earlier questions, about other limits. It keeps all of it when it can go
   * on at once. When it has to wait, it first gives back its attempts and what it was charged by a unit, so that others
   * can go on meanwhile, and waits for all of it as one question. When it is refused, it gives them back too. Its places
   * of open work, its plain rates and what has a real cost already stay. In every line it stands where it came first.
   */
  readonly holding?: readonly HeldOpen<string, string, boolean>[] | undefined;
}

/** What an answer to a framework says beside the usual. */
export interface ForHeaders {
  /**
   * The rate or the quota that refused, or else the one that is closest to its end. Never one that only watches, and
   * never one for `everyone`, which would tell how much the whole app is used. Absent when something else refused, and
   * while the store is away.
   */
  readonly closestRate?: RateState | undefined;
  /**
   * Every rate and quota that decides about this request, for a stranger to read. So without those that count a unit,
   * whose number says nothing to others, and without those for `everyone`. Worked out when it is called.
   */
  policies(): readonly Policy[];
}

/** Work that began with a request, and what its framework can do with it. */
export interface AdapterHeld extends HeldOpen<string, string, boolean>, ForHeaders {
  /** The limits at which it holds a place, of open work or of an attempt, until it ends. Without those that it has given back. */
  holds(): readonly string[];
  /** The work was never started: gives everything back. */
  cancel(): Promise<void>;
  /** Ends the places and keeps what the rates have counted, while a body takes its time. `end` still has to come. */
  letGo(): Promise<void>;
}

type Answer = Allowed<string> | Refused;

/** The answer to a question for which nothing is held, and what somebody may want to know or do later. */
interface Asked extends ForHeaders {
  readonly answer: Answer;
  /**
   * Open work, as `hold` gives it, for a request that was let in. Without it a cost stays as it was estimated, nobody is
   * told to stop, and `close` doesn't wait.
   */
  follow(
    options: Pick<AdapterOptions, "signal" | "route" | "moves">,
  ): HeldOpen<string, string, boolean>;
}

/** What a package for a framework needs. */
export interface Adapter {
  /** `hold` for names and callers that are known only while the program runs. A caller may be missing here. */
  hold(
    who: Readonly<Record<string, unknown>>,
    options: AdapterOptions,
  ): Promise<AdapterHeld | (Refused & ForHeaders)>;
  /** Does a request hold a place at this limit, or may it have to wait there? If not, `ask` is enough. Never changes. */
  needsHold(limit: string): boolean;
  /**
   * For limits that don't need `hold`: at once from `memory()`, and later from every other store. `about` is called when
   * more has to be known than who it is. Its `route` is called only for a notice, and its `hasLeft` when a store has taken
   * its time. If that says yes, nothing stays counted.
   */
  ask(
    who: Readonly<Record<string, unknown>>,
    about: () => Pick<AdapterOptions, "cost" | "costFault" | "nameless" | "faults" | "marked"> & {
      readonly route: () => string;
      readonly hasLeft: () => boolean;
    },
  ): Asked | Promise<Asked>;
  /** Of which kind each limit is, by its name. */
  readonly kinds: ReadonlyMap<string, LimitKind>;
  /** What this limit counts in place of requests, such as "tokens", so that it needs a cost. */
  unit(limit: string): string | undefined;
  /** Throws a `LimitError` when the cost names a unit that no limit counts. The amounts aren't looked at. */
  checkCost(cost: Readonly<Record<string, unknown>>): void;
  /**
   * The options that the app itself wrote for the package, by their names. Throws a `LimitError` for one that isn't
   * among the `names`. `where` begins its sentence, such as "fastifyLimiter()".
   */
  readOptions<Name extends string>(
    options: unknown,
    names: readonly Name[],
    where: string,
  ): Partial<Readonly<Record<Name, unknown>>>;
  /** Has a question named this limit since the start, of a route or of the app itself? One that skipped it counts too. */
  wasAsked(limit: string): boolean;
  /** Tells the app something: at once, and then at most once an hour. */
  notice(notice: Omit<Notice, "limiter" | "count">): void;
  /** Used when the app set no `log`. The first one stays. */
  useLog(log: (notice: Notice) => void): void;
  /** For `explain`: a route and the limits it has to pass. */
  route(name: string, limits: readonly string[], cost?: string): void;
}

type PolicyPart = Pick<ClaimPart, "name" | "settings" | "limit">;

/** Those that a stranger may read about: the rates and quotas that decide, without those for everyone. */
function findShown(parts: readonly ClaimPart[]): readonly PolicyPart[] {
  return parts.filter(
    ({ limit, isEveryone }) => !hasPlaces(limit.kind) && limit.enforced && !isEveryone,
  );
}

function findClosestRate(shown: readonly PolicyPart[], answer: Answer): RateState | undefined {
  const { limits } = answer;
  if (!answer.ok && answer.limit !== undefined) {
    const refusedAt = shown.find(({ name }) => name === answer.limit);
    return refusedAt && readRateState(refusedAt.name, limits);
  }
  return shown.reduce<RateState | undefined>((closest, { name }) => {
    const rate = readRateState(name, limits);
    if (rate === undefined) return closest;
    return closest === undefined || rate.left / rate.size < closest.left / closest.size
      ? rate
      : closest;
  }, undefined);
}

function readRateState(name: string, limits: States<string>): RateState | undefined {
  const state = limits[name];
  if (state?.fullAgainMs === undefined) return undefined;
  return { name, size: state.size, left: state.left, fullAgainMs: state.fullAgainMs };
}

function readPolicies(shown: readonly PolicyPart[], { limits }: Answer): readonly Policy[] {
  return shown
    .filter(({ settings }) => settings.unit === undefined)
    .map((part) => readPolicy(part, limits));
}

function readPolicy(part: PolicyPart, limits: States<string>): Policy {
  const { left, fullAgainMs } = limits[part.name] ?? {};
  return {
    name: part.name,
    ...readWindow(part),
    ...(left === undefined || fullAgainMs === undefined ? {} : { left, fullAgainMs }),
  };
}

function readWindow({
  settings: { calendar, periodMs },
  limit: { size, microsecondsPerUnit, periods = [0, 0, 0, 0] },
}: PolicyPart): Pick<Policy, "most" | "windowMs" | "isSteady"> {
  if (calendar === undefined) {
    // The store knows a rate with a burst by its pace alone.
    const most = size === 0 ? 0 : Math.round((periodMs * 1000) / microsecondsPerUnit);
    return { most, windowMs: periodMs, isSteady: true };
  }
  switch (calendar.every) {
    case Every.DAY:
      return { most: size, windowMs: DAY_MS, isSteady: true };
    case Every.WEEK:
      return { most: size, windowMs: 7 * DAY_MS, isSteady: true };
    default: {
      const [, began, ends] = periods;
      return { most: size, windowMs: ends - began, isSteady: false };
    }
  }
}

/** What was given out for one question. */
interface Begun {
  readonly arrivedAt: number;
  readonly who: Who;
  readonly parts: readonly ClaimPart[];
  readonly work: HeldWork;
}

function readHolding(
  all: readonly Begun[],
): Pick<AskOptions, "arrivedAt" | "whoBefore" | "holding"> {
  if (all.length === 0) return {};
  const arrivedAt = Math.min(...all.map((one) => one.arrivedAt));
  const whoBefore = all.map(({ who }) => who);
  if (all.every(({ work }) => work.spare.length === 0)) return { arrivedAt, whoBefore };
  const giveBack = async () => (await Promise.all(all.map(giveBackSpare))).flat();
  return { arrivedAt, whoBefore, holding: { giveBack } };
}

/** Answers with what it has given back, as it can be asked for again. */
async function giveBackSpare({ parts, work }: Begun): Promise<readonly ClaimPart[]> {
  const givenBack = new Set((await work.giveBackSpare()).map(({ limit }) => limit.key));
  return parts
    .filter(({ limit }) => givenBack.has(limit.key))
    .map((part) => ({ ...part, wasIn: true }));
}

/** Works out nothing of all this before somebody wants it, since most requests need only the answer. */
class AnsweredQuestion implements Asked {
  readonly answer: Answer;
  readonly #limiter: Limiter;
  readonly #who: Who;
  /** Absent for a plain rate alone. */
  readonly #claim: Claim | undefined;
  readonly #answeredAt = monotonicMs();

  constructor(limiter: Limiter, who: Who, answer: Answer, claim?: Claim) {
    this.answer = answer;
    this.#limiter = limiter;
    this.#who = who;
    this.#claim = claim;
  }

  get closestRate(): RateState | undefined {
    return findClosestRate(this.#findShown(), this.answer);
  }

  policies(): readonly Policy[] {
    return readPolicies(this.#findShown(), this.answer);
  }

  #findShown(): readonly PolicyPart[] {
    if (this.#claim !== undefined) return findShown(this.#claim.parts);
    const name = Object.keys(this.answer.limits)[0] ?? "";
    const rate = this.#limiter.plainRates.get(name);
    return rate === undefined || isEveryone(this.#who[name]) ? [] : [rate];
  }

  follow(options: Pick<AdapterOptions, "signal" | "route" | "moves">) {
    const startedAt = this.#answeredAt;
    const work = this.#limiter.follow(this.#claim, { ...options, startedAt, isEndHidden: true });
    return describeOpen(work, this.answer);
  }
}

export function createAdapter(limiter: Limiter, routes: ExplainedRoute[]): Adapter {
  const { limits, notices } = limiter;
  const withPlaces = new Set(
    [...limits].filter(([, { kind }]) => hasPlaces(kind)).map(([name]) => name),
  );
  /** Where this adapter finds again what it has given out. V8 would keep a request long after its end in a `WeakMap`. */
  const begun = Symbol("begun");
  interface GivenOut {
    readonly [begun]?: () => Begun;
  }
  /** Not within `hold`, so that nothing of what it gives out leads to the question, and so to the request of the framework. */
  const giveOut = (who: Who, { decided, answer, work: held }: Started) => {
    const { arrivedAt, parts } = decided.claim;
    const shown = findShown(parts);
    const closestRate = findClosestRate(shown, answer);
    const forHeaders: ForHeaders = {
      ...(closestRate === undefined ? {} : { closestRate }),
      policies: () => readPolicies(shown, answer),
    };
    if (held === undefined) return { ...answer, ...forHeaders };
    return {
      ...describeOpen(held, answer),
      ...forHeaders,
      holds: () => held.holds,
      cancel: () => held.cancel(),
      letGo: () => held.letGo(),
      [begun]: () => ({ arrivedAt, who, parts, work: held }),
    };
  };
  const countsUnit = (name: string) => limits.get(name)?.unit !== undefined;
  return {
    // Without an `await`, since a function that waits keeps all that it was given until then.
    async hold(who, options) {
      const { cost, costFault, nameless, noWait, signal, route, faults, moves, marked } = options;
      const { holding = [] } = options;
      const asked: AskOptions = {
        cost,
        costFault,
        nameless,
        mustNotWait: noWait,
        mayNameNone: true,
        signal,
        route,
        faults,
        mayLackCost: (limit) => !marked?.has(limit),
        ...readHolding(holding.flatMap((held) => (held as GivenOut)[begun]?.() ?? [])),
      };
      const isEndHidden = !Object.keys(who).some(
        (name) => withPlaces.has(name) && who[name] !== skip,
      );
      const work = () => ({ isEndHidden, signal, route, moves });
      return limiter.start(who, asked, work).then((started) => giveOut(who, started));
    },
    needsHold: (limit) => withPlaces.has(limit) || limits.get(limit)?.wait !== undefined,
    ask(who, about) {
      const one = limiter.takeOne(who);
      if (one !== undefined) return new AnsweredQuestion(limiter, who, one);
      const { cost, costFault, nameless, route, faults, marked, hasLeft } = about();
      const decided = limiter.decide(who, {
        cost,
        costFault,
        nameless,
        mayNameNone: true,
        route,
        faults,
        mayLackCost: (limit) => !marked?.has(limit),
        hasLeft,
        isFinal: !Object.keys(who).some(countsUnit),
      });
      return decided instanceof Promise
        ? decided.then(({ answer, claim }) => new AnsweredQuestion(limiter, who, answer, claim))
        : new AnsweredQuestion(limiter, who, decided.answer, decided.claim);
    },
    kinds: new Map([...limits].map(([name, { kind }]) => [name, kind])),
    unit: (limit) => limits.get(limit)?.unit,
    checkCost: (cost) => limiter.checkCost(cost),
    readOptions,
    wasAsked: (limit) => limiter.wasAsked(limit),
    notice: ({ code, message, limit, route, error }) =>
      notices.tell({ code, message }, { limit, route, error }),
    useLog: (log) => notices.useFrameworkLog(log),
    route: (name, names, cost) => {
      routes.push({ name, limits: names, cost });
    },
  };
}
