/** What a limit does with a request that finds no room. Waiting is written as `{ waitUpTo: { seconds: 5 } }`. */
export const OverLimit = {
  /** Refuse at once. The default. */
  REFUSE: "REFUSE",
  /** Refuse nobody, and report what would have been refused. */
  LOG_ONLY: "LOG_ONLY",
} as const;
export type OverLimit = (typeof OverLimit)[keyof typeof OverLimit];

/** What a limit does while the store is away. `memory()` never is. */
export const StoreDown = {
  /** Every process counts alone, with the same number. The default. */
  COUNT_IN_PROCESS: "COUNT_IN_PROCESS",
  /** Let the request through, uncounted. */
  ALLOW: "ALLOW",
  /** Refuse it: when the store is away, so is everything behind this limit. */
  REFUSE: "REFUSE",
} as const;
export type StoreDown = (typeof StoreDown)[keyof typeof StoreDown];

/**
 * What a quota is for. Each begins at midnight: a week on Monday, a month on the 1st, a year on January 1st, or on the
 * day that `begins` says.
 */
export const Every = {
  DAY: "DAY",
  WEEK: "WEEK",
  MONTH: "MONTH",
  YEAR: "YEAR",
} as const;
export type Every = (typeof Every)[keyof typeof Every];

/** Stands for a `burst` whose number is written elsewhere. */
export const Burst = {
  /** As many as the limit, whatever its number is: for plans, for a function, and for a number that comes from outside. */
  WHOLE_LIMIT: "WHOLE_LIMIT",
} as const;
export type Burst = (typeof Burst)[keyof typeof Burst];
