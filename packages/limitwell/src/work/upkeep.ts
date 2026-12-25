import { monotonicMs } from "../platform/clock.js";
import { type Cancel, everyInBackground } from "../platform/timers.js";
import type { UnreadAnswers } from "../reports/unread-answers.js";
import { isMemory } from "../stores/memory/memory.js";
import type { StoreAccess } from "../stores/store-access.js";
import type { Pauses } from "./pauses.js";
import type { PlaceKeeper } from "./place-keeper.js";
import type { RunningWorks } from "./running-works.js";
import type { Unsent } from "./unsent.js";

/** Three times within the life of a place, so that one lost call loses nothing. */
const EVERY_MS = 10_000;

export interface UpkeepParts {
  readonly access: StoreAccess;
  readonly runningWorks: RunningWorks;
  readonly placeKeeper: PlaceKeeper;
  readonly unsent: Unsent;
  readonly pauses: Pauses;
  readonly unreadAnswers: UnreadAnswers;
  /** The counts that are kept in this process. */
  readonly local: StoreAccess;
  readonly longestWorkMs: number;
}

/** What has to be done now and then while the process lives. */
export class Upkeep {
  readonly #with: UpkeepParts;
  #begin: () => void = () => undefined;
  #stop: Cancel | undefined;
  #isOver = false;

  constructor(parts: UpkeepParts) {
    this.#with = parts;
    const begun = new Promise<void>((resolve) => {
      this.#begin = resolve;
    });
    // A timer keeps the `AsyncLocalStorage` of whoever starts it. This one starts from here, or it would keep the
    // first request for as long as the process lives.
    void begun.then(() => {
      if (!this.#isOver) this.#stop = everyInBackground(EVERY_MS, () => void this.#run());
    });
  }

  /** Begins with the first request, since some platforms allow no timer before. */
  start(): void {
    this.#begin();
  }

  stop(): void {
    this.#isOver = true;
    this.#stop?.();
  }

  /**
   * The store answers again. First it gets to know the open work, or it would let others in on top, and then what has
   * ended meanwhile. When only a few calls had failed, it still knows all that it was told before.
   */
  async bringBack(wasAway: boolean): Promise<void> {
    const { pauses, placeKeeper, unsent } = this.#with;
    const isAllThere = placeKeeper.bringBack({ alsoKnown: wasAway });
    await pauses.send();
    if (await isAllThere) await unsent.send({ again: wasAway });
  }

  async #run(): Promise<void> {
    const {
      access,
      local,
      runningWorks,
      longestWorkMs,
      unreadAnswers,
      pauses,
      unsent,
      placeKeeper,
    } = this.#with;
    const now = monotonicMs();
    for (const work of runningWorks.all())
      if (now - work.aliveAt(now, longestWorkMs) > longestWorkMs) work.forget(longestWorkMs);
    unreadAnswers.tell();
    if (isMemory(local.store)) local.store.forgetOver();
    if (!access.canFail) return;
    if (access.isAway) {
      access.probe();
      return;
    }
    await pauses.send();
    // Before the ends, since a place is lost when nobody renews it, and ends that the store refuses would hold that up.
    await placeKeeper.renewAll();
    unsent.repeatUnanswered();
    await unsent.send({ again: true });
  }
}
