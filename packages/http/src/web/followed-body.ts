import { inBackground } from "./in-background.js";

type Read = Awaited<ReturnType<ReadableStreamDefaultReader["read"]>>;

/** Wants to know how far a body is. */
export interface Follower {
  /** A piece of it was handed on. */
  whenMoved(): void;
  /** Nothing works for it any more. It may be told twice. */
  whenEnded(): void;
  /** Nobody takes the rest of it. */
  whenLeft(): void;
  /** Something may still work for the rest, and nobody will see that end. */
  whenLost(): void;
}

interface HandOn {
  /** The answer that this body was copied from. When all of the body is there, this one is sent, as it is. */
  readonly own?: Response | undefined;
  /** Does the caller get the body? */
  readonly isWanted?: boolean;
}

/** What a handler has written out already comes within these, and then no stream has to be put around it. */
const READ_AHEAD = 3;

/** Bun hands on a text of 30 MB in as many. */
const READ_AHEAD_OF_COPY = 16;

/** Whoever sends an answer begins to read it at once. After this, something has put another one in its place. */
const MAY_STAY_UNREAD_MS = 30_000;

/** So long may a source take to stop at the signal of its request, and is seen to. */
const MAY_STOP_WITHIN_MS = 20;

/** The body of an answer, which is handed on piece by piece, so that its end is seen. */
export class FollowedBody {
  readonly #reader: ReadableStreamDefaultReader;
  readonly #follower: Follower;
  readonly #ahead: unknown[] = [];
  #next: Promise<Read>;
  #controller: ReadableStreamDefaultController | undefined;
  #unreadTimer: NodeJS.Timeout | undefined;
  #isLeft = false;

  constructor(body: ReadableStream, follower: Follower) {
    this.#reader = body.getReader();
    this.#follower = follower;
    this.#next = this.#read();
  }

  /** Answers with what is to be sent with this body. */
  async handOn(init: ResponseInit, { own, isWanted = true }: HandOn = {}): Promise<Response> {
    const tooLate = endOfTurn();
    const most = own === undefined ? READ_AHEAD : READ_AHEAD_OF_COPY;
    while (this.#ahead.length < most) {
      // An error of the source belongs to whoever reads the answer.
      const read = await Promise.race([this.#next.catch(() => undefined), tooLate]);
      if (read === undefined) break;
      if (read.done) {
        this.#follower.whenEnded();
        if (own !== undefined) return own;
        const [whole = new Uint8Array(), ...more] = this.#ahead;
        if (more.length === 0 && whole instanceof Uint8Array) return new Response(whole, init);
        break;
      }
      this.#ahead.push(read.value);
      this.#next = this.#read();
    }
    own?.body?.cancel().catch(() => undefined);
    if (!isWanted) void this.leave();
    return new Response(this.#isLeft ? null : this.#makeStream(), init);
  }

  /** Nobody takes any more of it. A source that stops at the signal of its request ends by itself, and only then is it known to have. */
  async leave(reason?: unknown): Promise<void> {
    if (this.#isLeft) return;
    this.#isLeft = true;
    clearTimeout(this.#unreadTimer);
    this.#follower.whenLeft();
    if (await this.#endsSoon()) this.#follower.whenEnded();
    else {
      this.#reader.cancel(reason).catch(() => undefined);
      this.#follower.whenLost();
    }
    this.#controller?.close();
  }

  #makeStream(): ReadableStream {
    this.#unreadTimer = inBackground(MAY_STAY_UNREAD_MS, () => {
      this.#controller?.error(new Error("Nobody has read this answer for 30 seconds"));
      this.#controller = undefined;
      void this.leave();
    });
    return new ReadableStream(
      {
        start: (controller) => {
          this.#controller = controller;
        },
        pull: (controller) => this.#pull(controller),
        cancel: (reason) => {
          this.#controller = undefined;
          return this.leave(reason);
        },
      },
      // Or it would read on by itself, while whoever takes the answer is slow.
      { highWaterMark: 0 },
    );
  }

  async #pull(controller: ReadableStreamDefaultController): Promise<void> {
    clearTimeout(this.#unreadTimer);
    if (this.#ahead.length > 0) {
      controller.enqueue(this.#ahead.shift());
      return;
    }
    try {
      const { done, value } = await this.#next;
      if (this.#isLeft) return;
      if (done) {
        this.#end(() => controller.close());
        return;
      }
      this.#next = this.#read();
      this.#follower.whenMoved();
      controller.enqueue(value);
    } catch (error) {
      if (!this.#isLeft) this.#end(() => controller.error(error));
    }
  }

  #end(tellReader: () => void): void {
    this.#controller = undefined;
    this.#follower.whenEnded();
    tellReader();
  }

  async #endsSoon(): Promise<boolean> {
    const tooLate = new Promise<undefined>((resolve) => {
      setTimeout(() => resolve(undefined), MAY_STOP_WITHIN_MS);
    });
    try {
      for (;;) {
        // It comes first, or a source that never lacks a piece would win for ever.
        const read = await Promise.race([tooLate, this.#next]);
        if (read === undefined || read.done) return read !== undefined;
        this.#next = this.#read();
        await endOfTurn();
      }
    } catch {
      return true;
    }
  }

  /** It may fail while nobody waits for it, which would end the process. */
  #read(): Promise<Read> {
    const read = this.#reader.read();
    read.catch(() => undefined);
    return read;
  }
}

/** Not every platform has `setImmediate`. */
function endOfTurn(): Promise<undefined> {
  return new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(() => resolve(undefined));
    else setTimeout(() => resolve(undefined), 0);
  });
}
