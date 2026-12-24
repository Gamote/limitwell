import type { Burst, Every, OverLimit, StoreDown } from "./choices.js";
import type { Duration } from "./duration.js";
import type { Beside, NamesCaller, WhoFor } from "./size.js";

/** Waits for room before refusing. Requests that wait have not been counted yet. */
export interface Wait<From extends string = string> {
  /** The longest wait, from the moment the request came in, at most a day. Keep it shorter than your callers' own patience. */
  waitUpTo: Duration;
  /** How many requests may wait at once in each process, whatever each of them costs. */
  maxWaiting?: MaxWaiting | undefined;
  /**
   * At a limit for `everyone`: callers take turns, one request each, so one who sends many holds nobody up. Whoever comes
   * new has their turn in the next round. Default: `false`, in the order of arrival.
   */
  takeTurns?: boolean | undefined;
  /**
   * The limit whose caller counts for `perCaller` and `takeTurns`, such as `"perUser"`. Needed only when a call names
   * different callers, such as a user and their team. Default: whoever this limit counts, and at one for `everyone`
   * whoever the call names at its other limits, all of them together.
   */
  callerFrom?: From | undefined;
}

/** How many requests may wait at once. Whoever comes then is refused. */
export interface MaxWaiting {
  /**
   * How many of one caller. Default: 100, and for open work twice the limit, at least 10 and at most 100. At a limit for
   * `everyone` the caller is whoever the call names at its other limits, and by default there is no number for each.
   */
  perCaller?: number | undefined;
  /**
   * How many at this limit altogether, never less than `perCaller`. Default: 1,000, and at a limit for `everyone` that
   * counts open work twice the limit, at least 10 and at most 1,000. A larger `perCaller` raises it.
   */
  total?: number | undefined;
}

/** What every limit can be told beside its number. */
export interface LimitOptions<S, Unit extends string, From extends string = string> {
  /**
   * What happens when there is no room. Default: `OverLimit.REFUSE`. For failures: an attempt waits up to 2
   * seconds for others that are still being checked.
   *
   * A wait helps only when room comes in time. Whoever has used up a rate at once gets nothing back before
   * the period is over, so to smooth calls over a few seconds, write a `burst` beside the wait.
   */
  overLimit?: OverLimit | Wait<From> | undefined;
  /**
   * What happens while the store is away, which `memory()` never is. Default: `StoreDown.COUNT_IN_PROCESS`, with the
   * limit's own number. A quota and a block go on from what this process saw last. `{ countInProcess: 7 }` gives each
   * process 7. A request that costs more than that is refused with `STORE_DOWN` meanwhile.
   */
  whenStoreDown?: StoreDown | { countInProcess: Beside<S> } | undefined;
  /** A unit you name, such as `"tokens"`. Then a request says its `cost` in that unit, at least 1. Default: a request counts 1. */
  counts?: Unit | undefined;
}

/** How the number of a limit is meant. */
export interface Meaning<S> {
  /**
   * Turns the number into a steady pace: after a quiet time so many may come at once, and then one more every
   * 0.6 seconds for 100 a minute. Nobody has to wait for a whole period then, but more than the number can
   * pass in one: at most `limit + burst - 1`, so 119 for 100 with a burst of 20.
   *
   * `Burst.WHOLE_LIMIT` stands for the limit itself, and `burst: 1` lets them pass one after the other.
   * Default: no pace, and the number is never passed.
   */
  burst?: Beside<S> | Burst | undefined;
}

/**
 * Keeps a caller out for a while who has passed the limit. For failures it begins with the one that fills the limit,
 * for a rate with the first request that is refused because of what was used. Whatever is refused meanwhile doesn't
 * make it longer. `retryAfterMs` says when it ends, and `reset` lifts it. A limit that only reports begins none.
 *
 * From 128 on, a request counts up to a 120th of the period longer, so whoever sends exactly the number all the time is
 * blocked too. Promise your callers a little less than you write here.
 */
export interface Block {
  /**
   * How long the first one lasts. At least as long as the period of the limit. It ends when nothing is used any more,
   * if that is later: with a `burst` above the number, or from 128 on, by up to a 120th of the period.
   */
  for: Duration;
  /**
   * Each block is twice as long as the one before, up to this. After as much time without a block, the next one is a
   * first one again. Default: every block is as long as the first.
   */
  upTo?: Duration | undefined;
}

interface Blocks<Unit extends string = never> {
  /**
   * `{ for: { minutes: 10 } }` keeps a caller out for ten minutes who has passed the limit. Not together with
   * `waitUpTo` on a rate, and such a limit can't be paused. Default: no block.
   */
  block?: [Unit] extends [never]
    ? Block | undefined
    : "A limit that counts a unit can't block, since the real cost is often known only later. Put the block on a second limit that counts requests";
}

/** What a rate can be told beside its number and its period. */
export interface RateOptions<S, Unit extends string, From extends string = string>
  extends LimitOptions<S, Unit, From>,
    Meaning<S>,
    Blocks<Unit> {}
/** What a limit on failures can be told beside its number and its period. A failure always counts 1. */
export interface FailureOptions<S, From extends string = string>
  extends Omit<LimitOptions<S, never, From>, "counts">,
    Meaning<S>,
    Blocks {}
/** What a quota can be told beside its number and what it is for. */
export interface QuotaOptions<S, Unit extends string, Who = WhoFor<S>, E extends Every = Every>
  extends Omit<LimitOptions<S, Unit>, "overLimit"> {
  /**
   * On which day it begins for a caller, at midnight, such as `(who: Customer) => who.paidSince`: a `Date`, or a text such
   * as `"2026-01-31"`. A month without a 31st begins on its last day. Take the day of the first payment and not the
   * start of the current billing period, from your own data and never from a request: with another day the count begins
   * again. When it can't be used, that is reported. Default: on the 1st, a week on Monday, and a year on January 1st.
   */
  begins?: [E] extends [typeof Every.DAY]
    ? "A quota for a day begins at midnight for everybody. Write Every.WEEK, Every.MONTH or Every.YEAR, or leave `begins` out"
    : (((who: Who) => Date | string) & NamesCaller<(who: NoInfer<Who>) => number>) | undefined;
  /** Where midnight is, by its name in the list of IANA, such as `"Europe/Berlin"`. Default: UTC. */
  timeZone?: string | undefined;
  /** Refuse, or only report. A quota can't wait: it may take weeks until there is room. Default: `OverLimit.REFUSE`. */
  overLimit?: OverLimit | undefined;
}

/** The options, and beside a size that is a function also its fallback. */
export type OptionsBeside<S, Options> = S extends (who: never) => number
  ? [
      options: Options & {
        /** The size when the function threw or gave no number, and for a caller who can't be named. Both are reported. */
        fallback: number;
      },
    ]
  : [options?: Options];
