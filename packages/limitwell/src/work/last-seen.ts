import type { Correction } from "../claims/charge.js";
import type { Checked, ClaimPart } from "../claims/claim.js";
import { StoreDown } from "../limits/choices.js";
import type { LimitSettings } from "../limits/limit.js";
import { monotonicMs } from "../platform/clock.js";
import type { MemoryStore } from "../stores/memory/memory.js";
import { RecentTimes } from "./recent-times.js";

/**
 * Keeps in this process what the store said last about quotas and blocks. Both last so long that a process which has to
 * count alone, and began from nothing, would hand out a whole month again, and let everybody in who is kept out.
 */
export class LastSeen {
  readonly #local: MemoryStore;
  /** When the question was asked whose answer is known, or when there was a reset. */
  readonly #asked: RecentTimes;

  /** `local` is where this process counts while the store is away. An answer comes within `answersWithinMs`. */
  constructor(local: MemoryStore, answersWithinMs: number) {
    this.#local = local;
    this.#asked = new RecentTimes(answersWithinMs);
  }

  /** `askedAt` is the time of the question: answers may overtake each other, and an older one says nothing new. */
  note(parts: readonly ClaimPart[], { limits }: Checked, askedAt: number): void {
    const askedAtDate = Date.now() - (monotonicMs() - askedAt);
    for (const [at, { settings, limit, here }] of parts.entries()) {
      const answer = limits[at];
      if (answer === undefined || !goesOnFromLastSeen(settings)) continue;
      if ((this.#asked.get(here.key) ?? 0) > askedAt) continue;
      this.#asked.set(here.key, askedAt);
      if (limit.block !== undefined) this.#local.noteBlock(here, answer, askedAtDate);
      else if (settings.calendar !== undefined) this.#local.noteQuota(here, answer, askedAtDate);
    }
  }

  /** What was asked before this moment says nothing any more. */
  forget({ here }: ClaimPart): void {
    this.#asked.set(here.key, monotonicMs());
  }

  /** What a request really cost, which the store is told as well, now or when it is back. */
  noteCost({ part: { limit, here, units }, cost }: Correction): void {
    // With a number of its own, this process counts apart from the store.
    if (here === limit) this.#local.noteCost(here, cost - units);
  }
}

/** Does this process need to know what the store said last about such a limit? */
export function goesOnFromLastSeen({
  whenStoreDown,
  block,
  calendar,
  countInProcess,
}: LimitSettings): boolean {
  if (whenStoreDown !== StoreDown.COUNT_IN_PROCESS) return false;
  return block !== undefined || (calendar !== undefined && countInProcess === undefined);
}
