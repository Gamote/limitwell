import { type Correction, holdsPlace } from "../claims/charge.js";
import { monotonicMs } from "../platform/clock.js";
import { REMEMBER_CALLS_MS } from "../stores/store.js";
import type { FinishJob } from "./finish-job.js";

interface LateCall {
  /** How many calls: a check, a renewal of its places, or both. */
  underWay: number;
  /** When the last of them was given up. */
  readonly since: number;
  /** The places of the same check whose end was sent meanwhile, by the key of their limit. */
  readonly ended: Map<string, Correction>;
  /** The upkeep has ended them once more, since no answer came. */
  isRepeated: boolean;
}

/**
 * Checks and renewals for which nobody waits any more, and which the store may still get: over several connections also
 * after the end of the same work. Then they open a place that nobody would end.
 */
export class LateCalls {
  /** By the number of the check, the oldest first. */
  readonly #calls = new Map<number, LateCall>();

  add(check: number): void {
    const now = monotonicMs();
    this.#forgetBefore(now - REMEMBER_CALLS_MS);
    const { underWay = 0, ended = new Map() } = this.#calls.get(check) ?? {};
    this.#calls.delete(check);
    this.#calls.set(check, { underWay: underWay + 1, since: now, ended, isRepeated: false });
  }

  noteEnds({ check, parts }: FinishJob): void {
    const call = this.#calls.get(check);
    if (call === undefined) return;
    for (const { part, cost } of parts)
      if (holdsPlace(part)) call.ended.set(part.limit.key, { part, cost });
  }

  /** One of them is over. Answers the places whose end was sent before that. */
  end(check: number): readonly Correction[] {
    const call = this.#calls.get(check);
    if (call === undefined) return [];
    const ended = [...call.ended.values()];
    call.ended.clear();
    call.underWay--;
    if (call.underWay === 0) this.#calls.delete(check);
    return ended;
  }

  /** The places that have ended while the answer of a call is still missing, by the number of the check. Each once. */
  takeUnanswered(): ReadonlyMap<number, readonly Correction[]> {
    const found = [...this.#calls].filter(([, call]) => call.ended.size > 0 && !call.isRepeated);
    for (const [, call] of found) call.isRepeated = true;
    return new Map(found.map(([check, { ended }]) => [check, [...ended.values()]]));
  }

  /** Some calls never end, as over a connection that hangs. */
  #forgetBefore(time: number): void {
    for (const [check, { since }] of this.#calls) {
      if (since > time) return;
      this.#calls.delete(check);
    }
  }
}
