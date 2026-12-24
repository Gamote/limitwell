import type { BlockSettings } from "./block.js";
import type { Calendar } from "./calendar.js";
import type { StoreDown } from "./choices.js";
import { LimitError } from "./limit-error.js";
import type { CheckedSize } from "./size.js";

/** What a limit bounds. */
export const LimitKind = {
  /** So much in a period. */
  RATE: "RATE",
  /** So much open at the same moment. */
  CONCURRENCY: "CONCURRENCY",
  /** So many failures in a period. Work that runs is held as a possible failure. */
  FAILURES: "FAILURES",
  /** So much in a day, a week, a month or a year of the calendar. */
  QUOTA: "QUOTA",
} as const;
export type LimitKind = (typeof LimitKind)[keyof typeof LimitKind];

/** Open work and attempts hold a place until they end. A rate and a quota only count. */
export function hasPlaces(kind: LimitKind): boolean {
  return kind === LimitKind.CONCURRENCY || kind === LimitKind.FAILURES;
}

/** Where the types of a limit keep what has to be said about a caller. There is nothing there at run time. */
export declare const whoType: unique symbol;
/** Where the types of a limit keep the unit that it counts. There is nothing there at run time. */
export declare const unitType: unique symbol;
/** Where the types of a limit keep the name in its `callerFrom`. There is nothing there at run time. */
export declare const callerFromType: unique symbol;

/**
 * Holds the name in `callerFrom` as what a method takes. So a limit whose name is known only as a `string` fits
 * everywhere, and one with a name that doesn't exist fits nowhere.
 */
export interface NamesCallerFrom<From extends string> {
  [callerFromType](from: From): void;
}

interface LimitOfKind<Kind extends LimitKind, Who, Unit extends string, From extends string>
  extends NamesCallerFrom<From> {
  readonly kind: Kind;
  readonly [whoType]: Who;
  readonly [unitType]: Unit;
}
/** So much in a period. Made by `rate` or `parseRate`. */
export interface RateLimit<
  Who = unknown,
  Unit extends string = string,
  From extends string = string,
> extends LimitOfKind<typeof LimitKind.RATE, Who, Unit, From> {}
/** So much open at the same moment. Made by `concurrency`. */
export interface ConcurrencyLimit<
  Who = unknown,
  Unit extends string = string,
  From extends string = string,
> extends LimitOfKind<typeof LimitKind.CONCURRENCY, Who, Unit, From> {}
/** So many failures in a period. Made by `failures`. */
export interface FailureLimit<Who = unknown, From extends string = string>
  extends LimitOfKind<typeof LimitKind.FAILURES, Who, never, From> {}
/** So much in a day, a week, a month or a year of the calendar. Made by `quota`. */
export interface QuotaLimit<Who = unknown, Unit extends string = string>
  extends LimitOfKind<typeof LimitKind.QUOTA, Who, Unit, never> {}
/** One limit, as `defineLimits` takes it. */
export type Limit = RateLimit | ConcurrencyLimit | FailureLimit | QuotaLimit;

/** How long requests may wait for room, and how many of them. */
export interface WaitSettings {
  readonly upToMs: number;
  /** How many of one caller. Absent when the limit's own default holds. */
  readonly perCaller: number | undefined;
  /** How many at the limit altogether. Absent when the default holds. */
  readonly total: number | undefined;
  readonly takeTurns: boolean;
  /** The limit whose caller counts here. Absent when that is whoever the call names. */
  readonly callerFrom: string | undefined;
}

/** A setting that the app may leave out. */
export type OptionalSetting = "overLimit" | "whenStoreDown";

/** What the app wrote about one limit, checked, with the defaults filled in. */
export interface LimitSettings {
  readonly kind: LimitKind;
  readonly size: CheckedSize;
  /** 0 for open work, and for a quota, whose periods aren't all equally long. */
  readonly periodMs: number;
  /** Only for a quota. */
  readonly calendar: Calendar | undefined;
  /** Says on which day a quota begins for a caller. Absent when it is the same day for everybody. */
  readonly begins: ((who: unknown) => unknown) | undefined;
  /** How long a caller is kept out who has passed the limit. */
  readonly block: BlockSettings | undefined;
  /** Without a burst the number is never passed in any one period. With one it is a steady pace. */
  readonly pace: boolean;
  /** Absent also at a pace, when the burst is the limit itself. */
  readonly burst: CheckedSize | undefined;
  /** The size when its function gives none. Always there beside a function. */
  readonly fallback: number | undefined;
  readonly logOnly: boolean;
  /** Absent when a request without room is refused at once. */
  readonly wait: WaitSettings | undefined;
  readonly whenStoreDown: StoreDown;
  /** What each process may count alone. Absent when it is the limit's own size. */
  readonly countInProcess: CheckedSize | undefined;
  /** Absent when each request counts 1. */
  readonly unit: string | undefined;
  readonly defaults: ReadonlySet<OptionalSetting>;
}

const SETTINGS = Symbol.for("limitwell.settings");

export function createLimit<Made extends Limit>(settings: LimitSettings): Made {
  return Object.freeze({ kind: settings.kind, [SETTINGS]: settings }) as unknown as Made;
}

/** The settings behind a limit. `name` is for the error when it is no limit at all. */
export function readSettings(limit: unknown, name: string): LimitSettings {
  const settings =
    typeof limit === "object" && limit !== null
      ? (limit as { readonly [SETTINGS]?: LimitSettings })[SETTINGS]
      : undefined;
  if (settings === undefined)
    throw new LimitError(
      `"${name}" is no limit. Write one with rate(), concurrency(), failures(), quota() or parseRate()`,
    );
  return settings;
}
