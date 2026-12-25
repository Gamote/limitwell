import {
  type CallerNames,
  ignoreCaller,
  ignoreCallers,
  isEveryone,
  knowCaller,
} from "../callers/caller-key.js";
import { skip } from "../limits/caller.js";
import { LimitKind, type LimitSettings, type WaitSettings } from "../limits/limit.js";
import { LimitError } from "../limits/limit-error.js";
import { hasNames } from "../limits/own-options.js";
import { countableCost, isUsable } from "../limits/size.js";
import { ignoreRejection } from "../platform/promises.js";
import { describe } from "../reports/describe.js";
import { NoticeCode } from "../reports/notice.js";
import type { NoticeContent, NoticePlace, Notices } from "../reports/notices.js";
import type { StoreLimit } from "../stores/store.js";
import type { StoreAccess } from "../stores/store-access.js";
import { sharesLine, unclearCaller } from "./caller-in-line.js";
import type { ClaimPart, Named } from "./claim.js";
import { Override } from "./override.js";
import { readBeginning } from "./read-beginning.js";
import { type Report, readSizes, type Sizes } from "./read-sizes.js";
import {
  type CallerAtLimit,
  type LimitForAll,
  limitFor,
  storeLimit,
  storeLimitForAll,
} from "./store-limit.js";

/** Which limits, and for whom. */
export type Who = Readonly<Record<string, unknown>>;
export type Cost = Readonly<Record<string, unknown>>;

/** Why a limit can't be asked in one way, as it follows the limit's name in the error. Nothing when it can. */
export type WhyNotAsked = (settings: LimitSettings) => string | undefined;

/** For plain JavaScript, and for names that the compiler couldn't see. */
export interface NameOptions {
  readonly cost?: Cost | undefined;
  /** Default: every limit can be asked. */
  readonly whyNot?: WhyNotAsked | undefined;
  /** A framework may have asked for every limit of a request before, so it may name none. */
  readonly mayNameNone?: boolean;
}

/** What a claim can say beside its callers. All but the cost comes from packages for a framework. */
export interface ReadOptions extends NameOptions {
  /** What the function for the cost threw. */
  readonly costFault?: unknown;
  readonly route?: NoticePlace["route"];
  /** What a function threw instead of naming the caller, by the limit's name. */
  readonly faults?: Who | undefined;
  /** Who is counted where a caller is missing. */
  readonly nameless?: (() => unknown) | undefined;
  /** Whom the same request has named in its earlier questions. */
  readonly whoBefore?: readonly Who[] | undefined;
  /** At which limits a missing cost isn't reported. Default: at none. */
  readonly mayLackCost?: ((limit: string) => boolean) | undefined;
}

export interface ReadParts {
  readonly parts: readonly ClaimPart[];
  readonly namedBefore: readonly Named[];
  /** The limits that aren't for this caller. */
  readonly skipped: readonly string[];
  /** The part whose cost can't be used, so that the claim has to be refused. */
  readonly badCostAt: ClaimPart | undefined;
}

/** A limit, and all of it that is the same for every request. */
interface KnownLimit {
  readonly settings: LimitSettings;
  /** Absent when its numbers depend on the caller or on the day, as both below. */
  readonly sizes: Sizes | undefined;
  readonly forAll: LimitForAll | undefined;
  /** For when this process counts alone. Absent also when it has no number of its own then. */
  readonly hereForAll: LimitForAll | undefined;
}

/** For plain JavaScript, where a caller alone, or a promise of one, would name no limit, and so pass them all. */
function checkWho(who: unknown, limits: ReadonlyMap<string, unknown>): void {
  if (hasNames(who)) return;
  const [name] = limits.keys();
  throw new LimitError(
    `Ask with the limits and who it is at each, such as { ${name}: id }, and not with ${describe(who)}`,
  );
}

/** Turns what the app gave into the parts of a claim, and reports what can't be used. */
export class ClaimReader {
  /** All that the limits count, beside requests. */
  readonly units: ReadonlySet<string>;
  /** The rates that are the same for every caller, where each request counts 1 and nobody waits. They may have a block. */
  readonly plainRates: ReadonlyMap<string, Pick<ClaimPart, "name" | "settings" | "limit">>;
  readonly #limiter: string;
  readonly #limits: ReadonlyMap<string, KnownLimit>;
  readonly #callerNames: CallerNames;
  /** Is there ever a time without the store, for which a limit can have a number of its own? */
  readonly #countsAlone: boolean;
  readonly #notices: Notices;
  /** The limits where it still has to be found out whether every call says whose request it is. */
  readonly #mayBeUnclear: Set<string>;

  constructor(
    limiter: string,
    limits: ReadonlyMap<string, LimitSettings>,
    { canFail }: Pick<StoreAccess, "canFail">,
    callerNames: CallerNames,
    notices: Notices,
  ) {
    this.#limiter = limiter;
    this.#limits = new Map(
      [...limits].map(([name, settings]) => [name, knowLimit(limiter, name, settings)]),
    );
    this.#callerNames = callerNames;
    this.#countsAlone = canFail;
    this.units = new Set([...limits.values()].flatMap(({ unit }) => unit ?? []));
    this.plainRates = new Map(
      [...this.#limits].flatMap(([name, { settings, forAll }]) =>
        isRate(forAll) && isPlain(settings)
          ? [[name, { name, settings, limit: forAll.limit }]]
          : [],
      ),
    );
    this.#notices = notices;
    const needCallers = [...limits].filter(
      ([, { wait }]) => wait !== undefined && needsCaller(wait),
    );
    this.#mayBeUnclear = new Set(needCallers.map(([name]) => name));
  }

  /** The rates that are the same for every caller. */
  get ratesForAll(): readonly LimitForAll[] {
    return [...this.#limits.values()].flatMap(({ forAll }) => (isRate(forAll) ? forAll : []));
  }

  /** The names of the limits that are asked. Throws for what the types refuse too. */
  checkNames(who: Who, { cost, whyNot, mayNameNone = false }: NameOptions): readonly string[] {
    checkWho(who, this.#limits);
    const names = Object.keys(who);
    try {
      for (const name of names) {
        const { settings } = this.#limitAt(name);
        const reason = whyNot?.(settings);
        if (reason !== undefined) throw new LimitError(`"${name}" ${reason}`);
      }
      if (cost !== undefined) this.checkUnits(cost, who);
    } catch (error) {
      ignoreCallers(who);
      throw error;
    }
    if (names.length === 0 && !mayNameNone) throw this.#noLimitNamed(whyNot);
    return names;
  }

  /** Such a question would let everybody through and tell nobody. */
  #noLimitNamed(whyNot: WhyNotAsked = () => undefined): LimitError {
    const reasons = [...this.#limits].map(([name, { settings }]) => [name, whyNot(settings)]);
    const [example] = reasons.find(([, reason]) => reason === undefined) ?? [];
    const [[first, reason] = []] = reasons;
    return new LimitError(
      example === undefined
        ? `No limit here can be named. "${first}" ${reason}`
        : `Name at least one limit, such as { ${example}: id }. For a visitor who isn't signed in, name a limit by address. When no limit is for this caller, write { ${example}: skip }`,
    );
  }

  /** With `who`, a cost that names no unit is answered with one that these limits count. */
  checkUnits(cost: Cost, who?: Who): void {
    if (!hasNames(cost)) throw new LimitError(this.#sayHowToWriteCost(cost, who));
    for (const unit of Object.keys(cost)) {
      // Not every one of them is read by a limit of this request.
      if (typeof cost[unit] !== "number") ignoreRejection(cost[unit]);
      if (!this.units.has(unit)) throw this.#unknownUnit(unit);
    }
  }

  #unknownUnit(unit: string): LimitError {
    const known =
      this.units.size === 0 ? "No limit counts any" : `The units are ${[...this.units].join(", ")}`;
    return new LimitError(`No limit counts "${unit}". ${known}`);
  }

  #sayHowToWriteCost(cost: unknown, who?: Who): string {
    const names = who === undefined ? [...this.#limits.keys()] : Object.keys(who);
    const unit = names.map((name) => this.#limits.get(name)?.settings.unit).find(Boolean);
    if (unit === undefined) return "None of these limits counts a unit, so leave `cost` out";
    return `Write the cost with its unit, such as { cost: { ${unit}: 2 } }, and not as ${describe(cost)}`;
  }

  /** At once, so that everything reaches the store in the order in which it was asked. `names` are those of `who`. */
  read(
    who: Who,
    names: readonly string[],
    options: ReadOptions,
    override: Override | undefined,
  ): ReadParts {
    const parts: ClaimPart[] = [];
    const skipped: string[] = [];
    const namedBefore = this.#knowBefore(who, options);
    let badCostAt: ClaimPart | undefined;
    for (const name of names) {
      const caller = who[name];
      if (badCostAt !== undefined && caller !== skip) {
        ignoreCaller(caller);
        continue;
      }
      const part = caller === skip ? undefined : this.#readPart(name, caller, options, override);
      if (part === undefined) skipped.push(name);
      else {
        parts.push(part);
        if (part.limit.units === 0) badCostAt = part;
      }
    }
    // Behind a cost that can't be used nobody was read, and the notice names all callers.
    if (badCostAt === undefined && this.#mayBeUnclear.size > 0)
      this.#tellUnclear(who, { parts, namedBefore }, options);
    return { parts, namedBefore, skipped, badCostAt };
  }

  /** Whom the request has named before matters only in a line that several callers share. */
  #knowBefore(who: Who, options: ReadOptions): readonly Named[] {
    const { whoBefore = [] } = options;
    if (whoBefore.length === 0) return [];
    const isShared = [who, ...whoBefore].some((one) =>
      Object.keys(one).some((name) => {
        const { settings } = this.#limitAt(name);
        return (
          settings.wait !== undefined && sharesLine({ settings, isEveryone: isEveryone(one[name]) })
        );
      }),
    );
    if (!isShared) return [];
    const know = (name: string, who: unknown): Named => {
      const { key: caller, isEveryone } = knowCaller(who, this.#callerNames, options.nameless);
      return { name, caller, isEveryone };
    };
    return whoBefore.flatMap((one) =>
      Object.keys(one)
        .filter((name) => one[name] !== skip)
        .map((name) => know(name, one[name])),
    );
  }

  /** Once for each limit. */
  #tellUnclear(
    who: Who,
    { parts, namedBefore }: Pick<ReadParts, "parts" | "namedBefore">,
    { route, whoBefore = [] }: ReadOptions,
  ): void {
    const isAsked = (limit: string) => [...whoBefore, who].some((one) => Object.hasOwn(one, limit));
    for (const part of parts) {
      if (!this.#mayBeUnclear.has(part.name)) continue;
      const problem = unclearCaller(part, [...namedBefore, ...parts], isAsked);
      if (problem === undefined) continue;
      this.#mayBeUnclear.delete(part.name);
      this.#notices.tell(problem, { limit: part.name, route });
    }
  }

  #limitAt(name: string): KnownLimit {
    const limit = this.#limits.get(name);
    if (limit !== undefined) return limit;
    throw new LimitError(
      `There is no limit called "${name}". The limits are ${[...this.#limits.keys()].join(", ")}`,
    );
  }

  /** Nothing when the limit only watches and the cost can't be used. When it refuses for that, the part has 0 units. */
  #readPart(
    name: string,
    who: unknown,
    options: ReadOptions,
    override: Override | undefined,
  ): ClaimPart | undefined {
    const { settings, sizes, forAll, hereForAll } = this.#limitAt(name);
    const { route, nameless } = options;
    const {
      key: caller,
      isNamed,
      isEveryone,
      problem,
    } = knowCaller(who, this.#callerNames, nameless);
    if (problem !== undefined)
      this.#notices.tell(problem, { limit: name, route, error: options.faults?.[name] });
    const { size, burst, inProcess } =
      sizes ?? readSizes(settings, who, isNamed, this.#reportAt(name, route));
    const beginning =
      settings.begins === undefined
        ? undefined
        : readBeginning(settings, who, isNamed, this.#reportAt(name, route));
    const enforced = !settings.logOnly && override !== Override.LOG_ONLY;
    const cost = this.#readCost(name, settings, options, enforced) ?? 0;
    const units = countableCost(cost);
    if (units === 0 && !enforced) return undefined;
    const at = { limiter: this.#limiter, name, settings, caller, beginning };
    const limit = limitAt(at, forAll, { size, burst }, units, enforced);
    const hasOwnNumberHere = this.#countsAlone && inProcess !== undefined;
    const here = hasOwnNumberHere
      ? limitAt(at, hereForAll, { size: inProcess }, units, enforced)
      : limit;
    return {
      name,
      settings,
      givenCaller: who,
      caller,
      isNamed,
      isEveryone,
      foundBy: isRate(forAll) ? caller : undefined,
      cost,
      limit,
      here,
      hasOwnNumberHere,
    };
  }

  #reportAt(limit: string, route: NoticePlace["route"]): Report {
    return ({ content, error }) => this.#notices.tell(content, { limit, route, error });
  }

  /** What it costs at this limit, whole and at least 1. Nothing when the cost can't be used. */
  #readCost(
    name: string,
    { unit }: LimitSettings,
    options: ReadOptions,
    enforced: boolean,
  ): number | undefined {
    if (unit === undefined) return 1;
    const { cost = {}, costFault, route } = options;
    const then = enforced ? "the request is refused" : "this limit doesn't count it";
    const tell = (content: NoticeContent, error?: unknown) =>
      this.#notices.tell(content, { limit: name, route, error });
    if (costFault !== undefined) {
      tell(unusableCost(`the function for the cost threw, so ${then}`), costFault);
      return undefined;
    }
    if (!Object.hasOwn(cost, unit)) {
      if (!options.mayLackCost?.(name))
        tell(
          unusableCost(
            `no cost in "${unit}" was given, so it counts as 1. Write \`cost: { ${unit}: 1 }\` if that is meant`,
          ),
        );
      return 1;
    }
    const units = cost[unit];
    // An estimate of nothing would pass every limit, and an empty field in a request is a 0 in JavaScript.
    if (isUsable(units)) return Math.max(1, Math.ceil(units));
    const instead =
      typeof units === "string"
        ? ". What comes with a request is often text, so turn it into a number first"
        : "";
    tell(unusableCost(`the cost in "${unit}" is ${describeCost(units)}, so ${then}${instead}`));
    return undefined;
  }
}

/** With fixed numbers a limit is the same for everybody, but for the caller in its key. A quota changes with the day. */
function knowLimit(limiter: string, name: string, settings: LimitSettings): KnownLimit {
  const { size, burst, countInProcess, calendar } = settings;
  const isFixed = [size, burst, countInProcess].every(
    (number) => number === undefined || typeof number === "number",
  );
  if (!isFixed || calendar !== undefined)
    return { settings, sizes: undefined, forAll: undefined, hereForAll: undefined };
  const sizes = readSizes(settings, undefined, false, () => undefined);
  const { inProcess } = sizes;
  const at = { limiter, name, settings };
  return {
    settings,
    sizes,
    forAll: storeLimitForAll(at, sizes),
    hereForAll: inProcess === undefined ? undefined : storeLimitForAll(at, { size: inProcess }),
  };
}

/** One of 0 isn't: it lets nobody through, however long they wait. */
function isPlain({ size, wait, unit, logOnly }: LimitSettings): boolean {
  const isMore = wait !== undefined || unit !== undefined || logOnly;
  return size !== 0 && !isMore;
}

function isRate(forAll: LimitForAll | undefined): forAll is LimitForAll {
  return forAll?.limit.kind === LimitKind.RATE;
}

/** The limit for this caller. What was put together `forAll` lacks only what is this request's own. */
function limitAt(
  at: CallerAtLimit,
  forAll: LimitForAll | undefined,
  sizes: { readonly size: number; readonly burst?: number | undefined },
  units: number,
  enforced: boolean,
): StoreLimit {
  if (forAll === undefined) return storeLimit(at, sizes, units, enforced);
  return limitFor(forAll, at.caller, units, enforced);
}

function needsCaller({ perCaller, takeTurns }: WaitSettings): boolean {
  return perCaller !== undefined || takeTurns;
}

function unusableCost(message: string): NoticeContent {
  return { code: NoticeCode.COST_UNUSABLE, message };
}

function describeCost(cost: unknown): string {
  return typeof cost === "string"
    ? `the text ${describe(cost)} and no number`
    : `${describe(cost)} and no number from 0 on`;
}
