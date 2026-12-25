import { randomId } from "../platform/random.js";

/** Names every call to the store that counts something, so that the store recognises one that arrives twice. */
export class CallNumbers {
  #process: string | undefined;
  #last = 0;

  /** Which process this is. Made at the first use, since some platforms have no random numbers before a request. */
  get process(): string {
    this.#process ??= randomId();
    return this.#process;
  }

  next(): number {
    return ++this.#last;
  }
}
