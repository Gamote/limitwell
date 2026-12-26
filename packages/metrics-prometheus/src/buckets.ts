import { LimitError } from "limitwell";
import { describe, readOptions } from "limitwell/store";

export interface PrometheusOptions {
  /**
   * The ranges that the histograms count in, by where each ends, in seconds, above 0 and rising. What takes longer than
   * the last is counted too. For work that may take two hours: `{ held: [60, 900, 3600, 7200] }`. Use the same in every
   * process, or their numbers can't be added up. A histogram that you leave out keeps its default.
   */
  buckets?:
    | {
        /** Of `limitwell_waited_seconds`. Default: 0.01 to 60. */
        waited?: readonly number[] | undefined;
        /** Of `limitwell_store_seconds`. Default: 0.0005 to 1. */
        store?: readonly number[] | undefined;
        /**
         * Of `limitwell_held_seconds`. Default: 0.01 to 900, for the 15 minutes that work may take unless `longestWork`
         * says more.
         */
        held?: readonly number[] | undefined;
      }
    | undefined;
}

type Name = keyof NonNullable<PrometheusOptions["buckets"]>;
export type Buckets = Readonly<Record<Name, readonly number[]>>;

const DEFAULTS: Buckets = {
  waited: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
  // Redis in the same data centre answers in less than one millisecond, and nobody waits long for it.
  store: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  held: [0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 60, 300, 900],
};
const NAMES = Object.keys(DEFAULTS) as Name[];

/** `options` comes from an app that may be written without types. */
export function readBuckets(options: unknown): Buckets {
  if (options === undefined) return DEFAULTS;
  const { buckets } = readOptions(options, ["buckets"], "prometheus()");
  const { waited, store, held } = readOptions(buckets, NAMES, "buckets");
  return {
    waited: readEnds(waited, "waited"),
    store: readEnds(store, "store"),
    held: readEnds(held, "held"),
  };
}

/** A registry has each histogram once, so every call for it has to ask for the same ranges. */
export function checkSameBuckets(first: Buckets, now: Buckets): void {
  if (first === now) return;
  const name = NAMES.find((one) => first[one].join() !== now[one].join());
  if (name === undefined) return;
  throw new LimitError(
    `buckets.${name} has to be the same in every prometheus() for one registry. The first has [${first[name].join(", ")}], this one [${now[name].join(", ")}]. A call without them asks for the defaults. Call it once and pass what it returns to every defineLimits(), or use another registry`,
  );
}

function readEnds(given: unknown, name: Name): readonly number[] {
  if (given === undefined) return DEFAULTS[name];
  const problem = findProblem(given);
  if (problem === undefined) return [...(given as readonly number[])];
  throw new LimitError(
    `buckets.${name} ${problem}. Write where each range ends, in seconds, above 0 and rising, such as [0.1, 1, 60]. The range above the last number is always there`,
  );
}

function findProblem(given: unknown): string | undefined {
  if (!Array.isArray(given)) return `is ${describe(given)}`;
  if (given.length === 0) return "is an empty list";
  // With `entries()`, which doesn't leave out the gaps of a list.
  for (const [i, end] of given.entries()) {
    const before = i === 0 ? 0 : given[i - 1];
    if (!Number.isFinite(end) || end <= before)
      return i === 0 ? `begins with ${describe(end)}` : `has ${describe(end)} after ${before}`;
  }
  return undefined;
}
