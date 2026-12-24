declare const special: unique symbol;

/** One count for all callers together: `{ provider: everyone }`. */
export interface Everyone {
  readonly [special]: "everyone";
}
/** This limit is not for this caller. */
export interface Skip {
  readonly [special]: "skip";
}

// Symbols, so that no caller can ever be called that. Shared by all copies of the package in a program.
/** One count for all callers together: `{ provider: everyone }`. */
export const everyone = Symbol.for("limitwell.everyone") as unknown as Everyone;
/** This limit is not for this caller: `{ perUser: user?.id ?? skip }`. */
export const skip = Symbol.for("limitwell.skip") as unknown as Skip;

/** Names one caller. `42` and `"42"` are the same caller. */
export type CallerId = string | number | bigint;

/** A name, or whatever your app knows about the caller, with the name as `id`. */
export type Caller = CallerId | Everyone | { readonly id: CallerId | Everyone };

/** A caller at a limit that has one number for each plan. */
export interface CallerWithPlan<Plan extends string> {
  /** Who it is. */
  readonly id: CallerId | Everyone;
  /** Which of the limit's numbers holds. */
  readonly plan: Plan;
}
