import { monotonicMs } from "../platform/clock.js";

/** When something happened last, by the key of a limit and caller. Forgets what is older than it has to know. */
export class RecentTimes {
  readonly #keptForMs: number;
  #recent = new Map<string, number>();
  #before = new Map<string, number>();
  #since = Number.NEGATIVE_INFINITY;

  constructor(keptForMs: number) {
    this.#keptForMs = keptForMs;
  }

  get(key: string): number | undefined {
    return this.#recent.get(key) ?? this.#before.get(key);
  }

  set(key: string, at: number): void {
    const now = monotonicMs();
    if (now - this.#since > this.#keptForMs) {
      this.#before = this.#recent;
      this.#recent = new Map();
      this.#since = now;
    }
    this.#recent.set(key, at);
  }
}
