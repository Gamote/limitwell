import type { ClaimPart } from "../claims/claim.js";
import { monotonicMs } from "../platform/clock.js";
import type { CallNumbers } from "../stores/call-numbers.js";
import type { StoreLimit } from "../stores/store.js";
import type { StoreAccess } from "../stores/store-access.js";

interface Pause {
  /** The same for each try, since the store may have made this pause although its answer never came. */
  readonly number: number;
  readonly limit: StoreLimit;
  readonly until: number;
}

/** Closes limits for a while. While the store is away this process keeps the pause, and tells it as soon as it is back. */
export class Pauses {
  readonly #access: StoreAccess;
  readonly #local: StoreAccess;
  readonly #numbers: CallNumbers;
  /** What the store hasn't confirmed yet, by the key of the limit. */
  readonly #unsent = new Map<string, Pause>();
  #sending: Promise<unknown> | undefined;

  constructor(access: StoreAccess, local: StoreAccess, numbers: CallNumbers) {
    this.#access = access;
    this.#local = local;
    this.#numbers = numbers;
  }

  async pause(parts: readonly ClaimPart[], ms: number): Promise<void> {
    const numbers = this.#numbers;
    // All of them at once, so that whoever asks after this finds none of them open.
    const here = parts.map((part) => {
      const pause = { process: numbers.process, number: numbers.next(), limit: part.here, ms };
      return this.#local.call((call) => this.#local.store.pause(pause, call));
    });
    await Promise.all(here);
    if (!this.#access.canFail) return;
    const until = monotonicMs() + ms;
    for (const { limit } of parts)
      if (until > (this.#unsent.get(limit.key)?.until ?? 0))
        this.#unsent.set(limit.key, { number: numbers.next(), limit, until });
    // Only its own: many callers can be paused at once, and each of these calls sends what it has.
    const own = parts.map(({ limit }) => limit.key);
    // One slow answer is no outage, and a pause is worth a second question.
    if (!(await this.#sendAll(own)) && !this.#access.isAway) await this.#sendAll(own);
  }

  /** After a reset. */
  forget(key: string): void {
    this.#unsent.delete(key);
  }

  /** All that the store hasn't confirmed yet, also when it comes back again while they are sent. */
  async send(): Promise<void> {
    // A Map also goes through what is added meanwhile.
    this.#sending ??= this.#sendAll(this.#unsent.keys()).finally(() => {
      this.#sending = undefined;
    });
    await this.#sending;
  }

  /** Answers no when the store didn't take one of them, and then the others stay as well. */
  async #sendAll(keys: Iterable<string>): Promise<boolean> {
    for (const key of keys) {
      const pause = this.#unsent.get(key);
      if (pause === undefined) continue;
      const ms = Math.ceil(pause.until - monotonicMs());
      if (ms > 0 && !(await this.#sendOne(pause, ms))) return false;
      // A longer one may have come meanwhile, which goes with its own call.
      if (this.#unsent.get(key) === pause) this.#unsent.delete(key);
    }
    return true;
  }

  async #sendOne({ number, limit }: Pause, ms: number): Promise<boolean> {
    const pause = { process: this.#numbers.process, number, limit, ms };
    try {
      await this.#access.call((call) => this.#access.store.pause(pause, call));
      return true;
    } catch {
      return false;
    }
  }
}
