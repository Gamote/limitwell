/// <reference lib="esnext.disposable" preserve="true" />

import type { Duration } from "../limits/duration.js";
import type { FailureLimit, QuotaLimit, RateLimit } from "../limits/limit.js";
import type { PlatformAbortSignal } from "../platform/abort.js";
import type { Allowed, Refused, States } from "../reports/answer.js";
import type {
  CheckQuestion,
  CheckWho,
  CostOption,
  FailedOption,
  HasFailures,
  KeysOf,
  LimitMap,
  NamesOf,
  OptionsIfNeeded,
  UnitsAt,
} from "./who.js";
import type { NOT_PAUSED, NOT_RESET, NOT_TAKEN } from "./why-not-asked.js";

/** What one piece of work holds while it runs. */
export interface Held<Name extends PropertyKey = string, Unit extends string = string>
  extends Allowed<Name> {
  /** Aborts when the caller has left, when the work ran longer than `longestWork`, or when `close` has waited for it long enough. */
  readonly signal: PlatformAbortSignal;
  /**
   * The real cost, once it is known, 0 or more. A fraction is rounded up, so choose a unit that a call costs more than
   * one of. Counted when the work ends, instead of the estimate, or at once when it has ended already. The last call
   * wins. A caller can break off a stream, so count while you send, not at its end.
   */
  setCost(real: { [U in Unit]?: number }): void;
}

/**
 * Held work whose end you tell. The first `end` counts, later calls do nothing, and it never rejects. With
 * `await using`, the end of the block is the end of the work; for a limit on failures it counts as failed, unless
 * `end` said otherwise before. Look at `ok` first: `if (!held.ok) return; await using work = held;`. A refused answer
 * can't be used that way, so forgetting it doesn't compile.
 */
export interface HeldOpen<Name extends PropertyKey, Unit extends string, Failures extends boolean>
  extends Held<Name, Unit>,
    AsyncDisposable {
  /** The work has ended. */
  end(...result: Failures extends true ? [result: { failed: boolean }] : []): Promise<void>;
}

/** What `run` answers when the work was done. */
export interface Done<Name extends PropertyKey, Value> extends Allowed<Name> {
  /** What the work gave back. */
  readonly value: Value;
}

interface SignalOption {
  /** Aborts when the caller leaves. That ends the wait, and tells the work. */
  signal?: PlatformAbortSignal | undefined;
}

/**
 * Under this key the limits have what `adapterOf` looks for. Every copy of Limitwell in an app knows it, since a package
 * for a framework may bring one of its own.
 */
export const ADAPTER = Symbol.for("limitwell.adapter");

/** Your limits, and what can be done with them. */
export interface Limits<L extends LimitMap> {
  /**
   * May this caller do one more? Counts it if so. For limits that don't need to know when the work ends.
   * The answer is an object, so look at `ok`: `if (await limits.take(...))` is always true, and that is reported.
   * When you only count, write `void answer.ok`.
   */
  take<const Who extends object>(
    who: CheckQuestion<L, NamesOf<L, RateLimit | QuotaLimit>, Who, typeof NOT_TAKEN>,
    ...options: OptionsIfNeeded<CostOption<UnitsAt<L, KeysOf<Who>>> & SignalOption>
  ): Promise<Allowed<KeysOf<Who>> | Refused<KeysOf<Who>>>;

  /** The same question, and then does the work. Whatever it holds is given back when the work ends, also when it throws. */
  run<const Who extends object, Value>(
    who: CheckQuestion<L, keyof L, Who, never>,
    work: (held: Held<KeysOf<Who>, UnitsAt<L, KeysOf<Who>>>) => Value | PromiseLike<Value>,
    ...options: OptionsIfNeeded<
      CostOption<UnitsAt<L, KeysOf<Who>>> &
        FailedOption<HasFailures<L, KeysOf<Who>>, Value> &
        SignalOption
    >
  ): Promise<Done<KeysOf<Who>, Value> | Refused<KeysOf<Who>>>;

  /** The same question, for work that doesn't fit into one function, such as a stream. You have to call `end`. */
  hold<const Who extends object>(
    who: CheckQuestion<L, keyof L, Who, never>,
    ...options: OptionsIfNeeded<CostOption<UnitsAt<L, KeysOf<Who>>> & SignalOption>
  ): Promise<
    | HeldOpen<KeysOf<Who>, UnitsAt<L, KeysOf<Who>>, HasFailures<L, KeysOf<Who>>>
    | Refused<KeysOf<Who>>
  >;

  /**
   * Nobody gets through at these limits for so long, at most a day, in any process, and then one after the other. For
   * an API that answered 429. Rejects for a limit with a `block`, which is for callers of your own. While the store is
   * away it holds in this process, and for all as soon as the store is back.
   */
  pause<const Who extends object>(
    who: CheckQuestion<L, NamesOf<L, RateLimit>, Who, typeof NOT_PAUSED>,
    time: Duration,
  ): Promise<void>;

  /** What these limits hold for this caller now. Counts nothing. Rejects with a `StoreDownError` when the store is away. */
  inspect<const Who extends object>(
    who: CheckWho<L, keyof L, Who, never>,
  ): Promise<States<KeysOf<Who>>>;

  /**
   * Forgets what this caller has used, to let somebody in again. Work that runs stays counted. Answers whether there
   * was anything to forget. Rejects with a `StoreDownError` when the store is away. Other processes may refuse for up
   * to a second longer. While two versions with very different sizes run, it forgets the count of the size that this
   * process has; the same holds for `pause`.
   */
  reset<const Who extends object>(
    who: CheckQuestion<L, NamesOf<L, RateLimit | FailureLimit | QuotaLimit>, Who, typeof NOT_RESET>,
  ): Promise<boolean>;

  /**
   * Every limit in plain words, with the routes it is used on, and every route that has no limit. Says `(default)`
   * where your app chose nothing for a request without room, or for a store that is away.
   */
  explain(): string;

  /**
   * For the end of the process: refuses what is new, ends every wait, and gives open work this long to end, at most a
   * day. `{ seconds: 0 }` gives it none. Work that still runs then is told to stop by its `signal`, and its place is
   * given back; an attempt counts as failed. Up to two seconds of this time can go to a store that is away, so that it
   * hears which work has ended. Called again, the shorter time holds. Rejects for a time that can't be used, and then
   * nothing is closed.
   */
  close(options: { within: Duration }): Promise<void>;
}
