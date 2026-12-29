import type { Skip } from "../limits/caller.js";
import type { FailureLimit, Limit, NamesCallerFrom, unitType, whoType } from "../limits/limit.js";

/** The limits of an app by their names. */
export interface LimitMap {
  readonly [name: string]: Limit;
}

/** Limits whose `callerFrom` names one of `Names`. */
export interface LimitsNaming<Names> {
  readonly [name: string]: Limit & NamesCallerFrom<Names & string>;
}

/** What a caller has to be at this limit. */
export type WhoAt<L extends Limit> = L[typeof whoType] | Skip;

/**
 * For packages that connect a framework: who is counted at each limit, as a function of what the framework gives. The
 * caller is written out, since the compiler would name `WhoAt` in its sentence and not what it stands for.
 */
export type WhoFrom<L extends LimitMap, From> = {
  readonly [Name in keyof L]?: (from: From) => L[Name][typeof whoType] | Skip;
};

/** The names of the limits of these kinds. */
export type NamesOf<L extends LimitMap, Kind extends Limit> = {
  [Name in keyof L]: L[Name] extends Kind ? Name : never;
}[keyof L];

/** The units that the limits named here count. */
export type UnitsAt<L extends LimitMap, Names> = Names extends keyof L
  ? L[Names][typeof unitType] & string
  : never;

/** Whether one of the limits named here counts failures. */
export type HasFailures<L extends LimitMap, Names> = [
  Extract<Names, NamesOf<L, FailureLimit>>,
] extends [never]
  ? false
  : true;

/** The names in a question, also when a condition chose between several: `take(user ? { perUser } : { perAddress })`. */
export type KeysOf<Who> = Who extends unknown ? keyof Who : never;

/**
 * Checks the names and the callers of one question. The first part is there for the editor, which offers the names of
 * the limits from it. The second answers a mistake with a sentence, and `Instead` is the one for a limit of a kind
 * that can't be asked this way.
 */
export type CheckWho<L extends LimitMap, May, Who, Instead extends string> =
  | ({ readonly [Name in May & keyof L]?: unknown } & {
      [Name in keyof Who]: string extends Name
        ? string extends keyof L
          ? Who[Name]
          : "Write the name of the limit out. One that is chosen while the program runs can't be checked"
        : Name extends keyof L
          ? Name extends May
            ? undefined extends Who[Name]
              ? `The caller for "${Name & string}" may be undefined. Name a caller, or write skip`
              : Who[Name] extends WhoAt<L[Name]>
                ? Who[Name]
                : WhoAt<L[Name]>
            : `"${Name & string}" ${Instead}`
          : `There is no limit called "${Name & string}"`;
    })
  | Whole<Who>;

declare const limit: unique symbol;

/**
 * `CheckWho` for a question that has to name a limit, or it would let everybody through. That is a mistake also when only
 * one half of a condition names none: `take(user ? { perUser } : {})`. The sentence belongs to a property that no editor
 * offers, or it would stand among the names of the limits.
 */
export type CheckQuestion<L extends LimitMap, May, Who, Instead extends string> = true extends (
  Who extends unknown
    ? NamesNothing<Who>
    : never
)
  ? { readonly [Name in May & keyof L]?: unknown } & {
      readonly [limit]: "Name at least one limit, or write skip as its caller";
    }
  : CheckWho<L, May, Who, Instead>;

/**
 * In the other half of a condition, the compiler writes the names of the first half as properties that may be missing.
 * Names that are chosen while the program runs may be any, and a caller of type `any` may be there.
 */
type NamesNothing<Who> = string extends keyof Who
  ? false
  : Partial<Who> extends Who
    ? [Exclude<Who[keyof Who], undefined>] extends [never]
      ? true
      : false
    : false;

/** Always `never`. From it the compiler takes a caller that a condition chose as a whole, and not only its first half. */
type Whole<Who> = [Who] extends [never] ? Who : never;

export type CostOption<Unit extends string> = [Unit] extends [never]
  ? { cost?: undefined }
  : {
      /** What this request costs, or your estimate. A fraction is rounded up, and less than 1 counts as 1. */
      cost: { [Name in Unit]: number };
    };

export type FailedOption<Failures extends boolean, Value> = Failures extends true
  ? {
      /**
       * Was this a failure? It gets what the work returned, and as a second value what it threw. When the work threw, the
       * first is `undefined`, so `(right) => !right` counts that as a failure, and `(right) => right === false` doesn't.
       * When it didn't, the second is `undefined`. Asked once, when the work has ended. Answers at once, not with a promise.
       */
      failed: (value: NoInfer<Value> | undefined, error: unknown) => boolean;
    }
  : { failed?: undefined };

/** The options may be left out when none of them is needed. */
export type OptionsIfNeeded<Options> =
  Partial<Options> extends Options ? [options?: Options] : [options: Options];
