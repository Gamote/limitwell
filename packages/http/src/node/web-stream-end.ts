import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import type { SentAnswer, StreamEnd } from "./stream-end.js";
import { wrapMethod } from "./wrap-method.js";

type Cancel = () => Promise<void>;

/**
 * Most web streams say that they are cancelled while their source is still at work, and only their reader sees whether the
 * source ended before that.
 */
export class WebStreamEnd implements StreamEnd {
  readonly #stream: ReadableStream;
  readonly #answer: SentAnswer;
  readonly #whenChanged: () => void;
  /** Its source is a connection, which ends when it is cancelled. */
  readonly #isFetched: boolean;
  #hasEnded = false;
  #isCancelled = false;
  #isBeingCancelled = false;

  constructor(
    stream: ReadableStream,
    { isFetched }: { readonly isFetched: boolean },
    answer: SentAnswer,
    whenChanged: () => void,
  ) {
    this.#stream = stream;
    this.#answer = answer;
    this.#whenChanged = whenChanged;
    this.#isFetched = isFetched;
    this.#watchReader();
    stream.cancel = wrapMethod(stream.cancel, (cancel) => (reason) => {
      const go = () => cancel.call(stream, reason);
      return stream.locked ? go() : this.#cancel(go);
    });
  }

  get isToCome(): boolean {
    return this.#isBeingCancelled;
  }

  get isHidden(): boolean {
    if (this.#hasEnded || this.#isBeingCancelled) return false;
    return this.#answer.callerLeft || this.#isCancelled || this.#isLeftStanding;
  }

  /** A framework may never read one that it can't send, such as the body of a `Response` for HEAD. */
  get #isLeftStanding(): boolean {
    return !Readable.isDisturbed(this.#stream as unknown as Readable);
  }

  #watchReader(): void {
    const stream = this.#stream;
    const getReader = stream.getReader as (
      options: unknown,
    ) => ReturnType<ReadableStream["getReader"]>;
    const watched = (options: unknown) => {
      const reader = getReader.call(stream, options);
      reader.cancel = wrapMethod(
        reader.cancel,
        (cancel) => (reason) => this.#cancel(() => cancel.call(reader, reason)),
      );
      const end = () => {
        this.#hasEnded ||= !this.#isCancelled;
        this.#whenChanged();
      };
      reader.closed.then(end, end);
      return reader;
    };
    stream.getReader = watched as ReadableStream["getReader"];
  }

  /** A turn later, so that a source which stops at the signal of its request ends by itself, and is seen to. */
  async #cancel(go: Cancel): Promise<void> {
    this.#isBeingCancelled = true;
    await new Promise((resolve) => setImmediate(resolve));
    this.#isCancelled = true;
    try {
      await go();
    } finally {
      this.#isBeingCancelled = false;
      this.#hasEnded ||= this.#isFetched;
      this.#whenChanged();
    }
  }
}
