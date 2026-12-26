import { type Allowed, Reason, type Refused } from "limitwell";

/** Why a wait ended, when the app closes. */
const APP_CLOSES = new Error("The app closes");

/**
 * An app, for as long as it takes requests. Who waits belongs to the app and not to the limits, since another app in
 * this process may use the same ones, and goes on when this one closes.
 */
export class OpenApp {
  #isClosing = false;
  readonly #waiting = new Set<AbortController>();

  /** A request that would begin to wait now is refused. */
  readonly isClosing = (): boolean => this.#isClosing;

  /** Everybody who waits is refused, and nobody starts to wait any more. */
  close(): void {
    this.#isClosing = true;
    for (const waiting of this.#waiting) waiting.abort(APP_CLOSES);
  }

  addWaiting(waiting: AbortController): void {
    this.#waiting.add(waiting);
  }

  removeWaiting(waiting: AbortController): void {
    this.#waiting.delete(waiting);
  }
}

/** The core knows only that nobody waits any more, and not that the app is closing. */
export function sayClosing<Answer extends Allowed<string> | Refused>(answer: Answer): Answer {
  const isLeft = !answer.ok && answer.reason === Reason.CALLER_LEFT;
  return isLeft ? { ...answer, reason: Reason.CLOSING } : answer;
}

/** Did this wait end because the app closes? */
export function endedByClosing({ signal }: AbortController): boolean {
  return signal.reason === APP_CLOSES;
}
