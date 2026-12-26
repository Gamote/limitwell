/** One run of a handler, which ends when its promise does. */
export class HandlerRun {
  readonly #sendsWhatHandlersGive: boolean;
  #whenEnded: (() => void) | undefined;
  #given: unknown;
  #isThrough = false;
  #hasEnded = false;
  #hasThrown = false;
  #mayGoOn = false;
  #gaveNothing = false;

  /** What a handler gives says nothing unless the framework sends it. */
  constructor(sendsWhatHandlersGive: boolean) {
    this.#sendsWhatHandlersGive = sendsWhatHandlersGive;
  }

  get hasEnded(): boolean {
    return this.#hasEnded;
  }

  /** It threw, or gave back an error that is sent as if it had been thrown. */
  get hasThrown(): boolean {
    return this.#hasThrown;
  }

  /** It gave back nothing at once. Something that it began may go on, answer later, and never be seen to end. */
  get mayGoOn(): boolean {
    return this.#mayGoOn;
  }

  /** Its promise gave nothing. A framework may answer for it, and perhaps only while somebody waits. */
  get gaveNothing(): boolean {
    return this.#gaveNothing;
  }

  run(handler: () => unknown): unknown {
    this.#given = takeOnce(this.#start(handler));
    this.#isThrough = true;
    if (this.#whenEnded !== undefined) this.#watchPromise();
    return this.#given;
  }

  /** Also while the handler is at work already. Until then nobody waits for its promise, since that has its price. */
  watch(whenEnded: () => void): void {
    this.#whenEnded = whenEnded;
    if (this.#isThrough) this.#watchPromise();
  }

  #watchPromise(): void {
    const given = this.#given;
    if (this.#hasEnded) this.#whenEnded?.();
    else if (given instanceof Promise)
      given.then(
        (value) => {
          const sent = this.#readSent(value);
          this.#gaveNothing = sent === undefined;
          this.#end(sent instanceof Error);
        },
        () => this.#end(true),
      );
    else {
      const sent = this.#readSent(given);
      this.#end(sent instanceof Error, sent === undefined);
    }
  }

  #readSent(value: unknown): unknown {
    return this.#sendsWhatHandlersGive ? value : undefined;
  }

  #start(handler: () => unknown): unknown {
    try {
      return handler();
    } catch (error) {
      this.#isThrough = true;
      this.#end(true);
      throw error;
    }
  }

  #end(hasThrown: boolean, mayGoOn = false): void {
    this.#hasEnded = true;
    this.#hasThrown = hasThrown;
    this.#mayGoOn = mayGoOn;
    this.#whenEnded?.();
  }
}

/**
 * A query of a database is sent each time that somebody calls its `then`. Its promise does that once, for the framework and
 * for us.
 */
function takeOnce(given: unknown): unknown {
  const then = (given as { readonly then?: unknown } | null | undefined)?.then;
  return typeof then === "function" ? Promise.resolve(given) : given;
}
