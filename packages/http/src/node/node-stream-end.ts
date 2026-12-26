import { Transform } from "node:stream";
import type { SentAnswer, StreamEnd } from "./stream-end.js";
import type { WatchedStream } from "./watched-stream.js";

/** A stream that is broken off closes only when the step has ended that it was in, such as a query. */
export class NodeStreamEnd implements StreamEnd {
  readonly #watched: WatchedStream;
  readonly #answer: SentAnswer;

  constructor(watched: WatchedStream, answer: SentAnswer) {
    this.#watched = watched;
    this.#answer = answer;
  }

  get isToCome(): boolean {
    const { stream, hasEnded, hasClosed, wasPiped } = this.#watched;
    if (hasEnded || hasClosed) return false;
    // Those of older packages don't know `closed`, and some never tell.
    if (stream.destroyed) return stream.closed !== undefined;
    // A framework may read a stream to its end for nobody, when the answer has no body, as with HEAD.
    return !wasPiped && stream.readableFlowing === true;
  }

  get isHidden(): boolean {
    const { hasEnded, hasClosed, mayBeAtWork } = this.#watched;
    if (hasEnded || this.isToCome) return false;
    // Something else was sent in its place, such as an error, and the framework may leave it open.
    if (!hasClosed) return mayBeAtWork;
    return this.#answer.callerLeft && this.#isWrittenByOthers;
  }

  /** Its content comes from code that writes into it, which goes on when the stream has closed. */
  get #isWrittenByOthers(): boolean {
    const { stream, hadSource } = this.#watched;
    if (!(stream instanceof Transform) || hadSource) return false;
    return !stream.writableEnded && !this.#answer.handlerOutlastedCaller;
  }
}
