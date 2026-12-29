/** Fewer can all be broken input by chance. Many more would never come together in a small app that starts anew every day. */
const ENOUGH = 20;

/** Another package has limited the request, and nobody looked at a password. */
const TOO_MANY_REQUESTS = 429;

/** What a route has refused while `failed` has called nothing a failure. */
export class RefusedAttempts {
  /** The limit on failures that the route names. */
  readonly limit: string;
  readonly #statuses = new Set<number>();
  #count = 0;
  #hasSeenFailure = false;

  constructor(limit: string) {
    this.limit = limit;
  }

  get count(): number {
    return this.#count;
  }

  get statuses(): readonly number[] {
    return [...this.#statuses].sort((one, other) => one - other);
  }

  /**
   * Answers whether so many without a failure are worth a notice. `mayHideRefusal` says that a 500 stands for any error,
   * also for one of which the app makes a refusal.
   */
  add(status: number, hasFailed: boolean, mayHideRefusal: boolean): boolean {
    this.#hasSeenFailure ||= hasFailed;
    if (this.#hasSeenFailure || !(mayRefuseGuess(status) || (mayHideRefusal && status === 500)))
      return false;
    this.#statuses.add(status);
    this.#count += 1;
    return this.#count >= ENOUGH;
  }
}

function mayRefuseGuess(status: number): boolean {
  return status >= 400 && status < 500 && status !== TOO_MANY_REQUESTS;
}
