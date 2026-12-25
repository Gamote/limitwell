import type { DefineStoreOptions } from "../src/store.ts";

type Change = DefineStoreOptions["change"];

export interface TableOptions {
  /** Rows that are over are still found, as in a database that hasn't come to delete them. */
  readonly keepsWhatIsOver?: boolean;
}

/** What somebody can get wrong who writes a `change`. */
export interface Mistakes {
  /** Locks only the keys under which there is something. */
  readonly locksNoMissingKey?: boolean;
  /** Reads and saves without a lock. */
  readonly locksNothing?: boolean;
  /** Decides, and saves nothing. */
  readonly savesNothing?: boolean;
  /** So far the clock of this server is ahead of the others. */
  readonly clockAheadMs?: number;
}

/** A database in memory: texts under keys, a lock for each key, and a turn between reading and saving. */
export class Table {
  readonly rows = new Map<string, { readonly value: string; readonly until: number }>();
  /** Whoever comes next for a key waits for the last one that came. */
  readonly #locks = new Map<string, Promise<void>>();
  readonly #keepsWhatIsOver: boolean;
  #aheadMs = 0;

  constructor({ keepsWhatIsOver = false }: TableOptions = {}) {
    this.#keepsWhatIsOver = keepsWhatIsOver;
  }

  readonly moveClock = (ms: number): void => {
    this.#aheadMs += ms;
  };

  now(): number {
    return Date.now() + this.#aheadMs;
  }

  /** The `change` of one server. */
  connect(mistakes: Mistakes = {}): Change {
    const { locksNoMissingKey, locksNothing, savesNothing, clockAheadMs = 0 } = mistakes;
    return async (keys, decide) => {
      if (keys.length === 0) throw new Error("Nobody asks a store about nothing");
      const locked = keys.filter((key) => !locksNoMissingKey || this.rows.has(key));
      const unlock = await this.#lock(locksNothing ? [] : locked);
      try {
        const now = this.now() + clockAheadMs;
        for (const key of keys) this.#deleteIfOver(key, now);
        const values = keys.map((key) => this.rows.get(key)?.value);
        await undefined;
        for (const { key, value, until } of decide(values, now)) {
          if (savesNothing) continue;
          this.rows.set(key, { value, until });
          this.#deleteIfOver(key, now);
        }
      } finally {
        unlock();
      }
    };
  }

  #deleteIfOver(key: string, now: number): void {
    const { until = now } = this.rows.get(key) ?? {};
    if (until < now && !this.#keepsWhatIsOver) this.rows.delete(key);
  }

  /** One after the other, as a database does that locks each row when it comes to it. */
  async #lock(keys: readonly string[]): Promise<() => void> {
    const unlocks: (() => void)[] = [];
    for (const key of keys) {
      const before = this.#locks.get(key);
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#locks.set(key, promise);
      unlocks.push(() => {
        if (this.#locks.get(key) === promise) this.#locks.delete(key);
        resolve();
      });
      await before;
    }
    return () => {
      for (const unlock of unlocks) unlock();
    };
  }
}
