/** What a handler does. It goes on until the test ends it. */
export class Work {
  begun = 0;
  ended = 0;
  readonly #ends: (() => void)[] = [];

  /** How many run now. */
  get open(): number {
    return this.begun - this.ended;
  }

  readonly run = async (): Promise<string> => {
    this.begun += 1;
    await new Promise<void>((resolve) => {
      this.#ends.push(resolve);
    });
    this.ended += 1;
    return "done";
  };

  /** All that run now. */
  end(): void {
    for (const end of this.#ends.splice(0)) end();
  }
}
