import { monotonicMs } from "../../platform/clock.js";
import { REMEMBER_CALLS_MS } from "../store.js";

/** Names a call that a store may get twice. */
interface NumberedCall {
  readonly process: string;
  readonly number: number;
}

interface FirstAnswer {
  readonly answer: boolean;
  readonly at: number;
}

/** What calls were answered the first time, so that one which arrives again changes nothing. */
export class FirstAnswers {
  /** The oldest first. */
  readonly #kept = new Map<string, FirstAnswer>();

  find(call: NumberedCall): boolean | undefined {
    this.forgetOver();
    return this.#kept.get(callName(call))?.answer;
  }

  keep(call: NumberedCall, answer: boolean): void {
    this.#kept.set(callName(call), { answer, at: monotonicMs() });
  }

  forgetOver(): void {
    const now = monotonicMs();
    for (const [name, { at }] of this.#kept) {
      if (now - at < REMEMBER_CALLS_MS) return;
      this.#kept.delete(name);
    }
  }
}

function callName({ process, number }: NumberedCall): string {
  return `${process}.${number}`;
}
