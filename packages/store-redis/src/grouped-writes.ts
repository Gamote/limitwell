import { atEndOfTurn } from "./platform.js";

/** The stream of a client, as far as it is needed here. Every stream of Node that can be written to has both. */
interface HoldableStream {
  cork(): void;
  uncork(): void;
}

/**
 * How many commands wait for each other at most. With all of a turn, Redis has nothing to do until the last one is
 * written, and then the process has nothing to do until Redis has answered them all.
 */
const MOST_TOGETHER = 16;

/**
 * Writes the commands of one turn together, since each write is a call to the system for the process and for Redis. The
 * stream holds them back, so they keep their order, also with what the app sends through the same client.
 */
export class GroupedWrites {
  #held: HoldableStream | undefined;
  #count = 0;

  /** To be called right before each command is written to the stream. */
  beforeWrite(stream: unknown): void {
    if (this.#held === undefined) {
      this.#hold(stream);
    } else if (this.#count === MOST_TOGETHER) {
      this.#held.uncork();
      this.#held.cork();
      this.#count = 0;
    }
    this.#count++;
  }

  #hold(stream: unknown): void {
    if (atEndOfTurn === undefined || !isHoldable(stream)) return;
    stream.cork();
    this.#held = stream;
    this.#count = 0;
    // By then the client can have another stream, and this one still has to be let go.
    atEndOfTurn(() => {
      this.#held = undefined;
      stream.uncork();
    });
  }
}

function isHoldable(stream: unknown): stream is HoldableStream {
  const { cork, uncork } = (stream ?? {}) as Partial<HoldableStream>;
  return typeof cork === "function" && typeof uncork === "function";
}
