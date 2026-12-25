import { monotonicMs } from "../../platform/clock.js";
import { after } from "../../platform/timers.js";

/**
 * So long nothing may come back from a store that was asked something. Each answer begins this time anew, since a
 * thousand calls that take turns may take longer than that.
 */
const SILENCE_MS = 10_000;

/** Ends a test that would wait for ever, and names what it waits for. */
export class EndlessCalls {
  #heardAt = 0;

  expectEnd<Answer>(name: string, call: Answer | Promise<Answer>, advice = ""): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const look = () => {
        const silentMs = monotonicMs() - this.#heardAt;
        if (silentMs < SILENCE_MS) cancel = after(SILENCE_MS - silentMs, look);
        else
          reject(
            new Error(
              `\`${name}\` never ended, and nothing else did for ${SILENCE_MS / 1000} seconds${advice}`,
            ),
          );
      };
      let cancel = after(SILENCE_MS, look);
      const hear = () => {
        cancel();
        this.#heardAt = monotonicMs();
      };
      Promise.resolve(call).finally(hear).then(resolve, reject);
    });
  }
}
