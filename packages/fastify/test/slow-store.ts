import { memory, NoConnection, type Store } from "limitwell";

/** Stands for a database that all processes of an app share, behind a network that a test can slow down or break. */
export class SlowStore implements Store {
  readonly name = "Database";
  answersAfterMs = 0;
  isAway = false;
  /** How many calls are on their way. */
  asked = 0;
  readonly #counts = memory();

  readonly check: Store["check"] = (...all) => this.#send(() => this.#counts.check(...all));
  readonly finish: Store["finish"] = (...all) => this.#send(() => this.#counts.finish(...all));
  readonly renew: Store["renew"] = (...all) => this.#send(() => this.#counts.renew(...all));
  readonly pause: Store["pause"] = (...all) => this.#send(() => this.#counts.pause(...all));
  readonly inspect: Store["inspect"] = (...all) => this.#send(() => this.#counts.inspect(...all));
  readonly reset: Store["reset"] = (...all) => this.#send(() => this.#counts.reset(...all));

  async #send<T>(ask: () => Promise<T>): Promise<T> {
    if (this.isAway) throw new NoConnection("ECONNREFUSED");
    this.asked += 1;
    const answer = await ask();
    if (this.answersAfterMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.answersAfterMs));
    this.asked -= 1;
    return answer;
  }
}
