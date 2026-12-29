import { Exchange } from "./exchange.js";
import { FollowedBody } from "./followed-body.js";

/**
 * A request and its answer where a framework has them only as the web's own `Request` and `Response`, on any server. The
 * framework hands on what a route has answered, so a middleware sees when the route has ended, and says so with `answer`.
 */
export abstract class WebExchange extends Exchange {
  override readonly readsBody = false;
  override readonly streams = { areToEnd: false, mayGoOn: false };
  #body: FollowedBody | undefined;
  #piecesSent = 0;
  #isListening = false;
  #isAnswered = false;
  #isSignalShown = false;
  #hasLeft = false;
  #hasLeftUnanswered = false;

  /** Aborts when the caller leaves. Read only when somebody needs it, since many servers make it only then. */
  protected abstract get signal(): AbortSignal | undefined;

  override get callerLeft(): boolean {
    return this.#hasLeft;
  }

  override get isOver(): boolean {
    return this.#isAnswered || this.#hasLeft;
  }

  override get isAnswered(): boolean {
    return this.#isAnswered;
  }

  override get isWorkedOut(): boolean {
    return this.#isAnswered;
  }

  /** Whatever came only after the caller had left has to be a success, or nobody knows how the attempt ended. */
  override get wasStopped(): boolean {
    return this.#hasLeftUnanswered && this.status >= 400;
  }

  /** Many routes stop when their caller has left. That says something only where the route is for attempts. */
  override get isSilenceFailure(): boolean {
    return this.isForAttempts;
  }

  /** Does the caller get the body of an answer? */
  protected get wantsBody(): boolean {
    return true;
  }

  override showSignal(): boolean {
    this.#isSignalShown ||= !this.#isAnswered;
    return this.#isSignalShown;
  }

  /**
   * A route that holds open work has ended, and its answer goes on to `answer`. Its body may still be worked on until
   * then, and perhaps after that. When something above the route has answered in its place, nobody takes its own answer.
   */
  expectBody(): void {
    if (!this.#isAnswered) this.streams.areToEnd = true;
  }

  /**
   * Everything that is limited has ended. Without a response nothing has answered. Gives back what is to be sent, which is
   * the same `response` where nobody waits for the end of its body.
   *
   * `findWritten` finds out whether the app writes the answer beside it. Then it says when that is over, and whether the
   * app has ended it.
   */
  answer(
    response?: Response,
    findWritten?: (response: Response) => Promise<boolean> | undefined,
  ): Response | undefined | Promise<Response> {
    this.#isAnswered = true;
    if (response !== undefined && (this.streams.areToEnd || this.#isSignalShown)) {
      this.streams.areToEnd = true;
      const written = findWritten?.(response);
      if (written !== undefined) {
        this.tell();
        void written.then((hasEnded) => (hasEnded ? this.#endBody() : this.#loseBody()));
        return response;
      }
      const own = isOnBun() ? response : undefined;
      const parts = takeApart(response, own !== undefined);
      if (parts !== undefined)
        return this.#follow(parts.body).handOn(parts.init, { own, isWanted: this.wantsBody });
    }
    this.#endBody();
    return response;
  }

  override watchTraffic(): () => boolean {
    let before = this.#piecesSent;
    return () => {
      const hasMoved = this.#piecesSent > before;
      before = this.#piecesSent;
      return hasMoved;
    };
  }

  /** An app gives its answer back here, and sends nothing by itself. */
  override watchAnswers(): () => boolean {
    return () => false;
  }

  protected override listen(): void {
    if (this.#isListening) return;
    this.#isListening = true;
    const { signal } = this;
    if (signal?.aborted) this.#leave();
    else signal?.addEventListener("abort", () => this.#leave(), { once: true });
  }

  #leave(): void {
    // Some servers abort the signal also when a whole answer is out.
    if (this.#hasLeft || (this.#isAnswered && !this.streams.areToEnd)) return;
    this.#hasLeft = true;
    this.#hasLeftUnanswered = !this.#isAnswered;
    this.tell();
    void this.#body?.leave();
  }

  #follow(body: ReadableStream): FollowedBody {
    const followed = new FollowedBody(body, {
      whenMoved: () => {
        this.#piecesSent += 1;
      },
      whenEnded: () => this.#endBody(),
      whenLeft: () => this.#leave(),
      whenLost: () => this.#loseBody(),
    });
    this.#body = followed;
    this.tell();
    // Nobody may ever read this, and the signal has come already.
    if (this.#hasLeft) void followed.leave();
    return followed;
  }

  #endBody(): void {
    this.streams.areToEnd = false;
    this.streams.mayGoOn = false;
    this.tell();
  }

  #loseBody(): void {
    this.streams.areToEnd = false;
    this.streams.mayGoOn = true;
    this.tell();
  }
}

/** Such as an answer from `fetch` that the app has read already. Nobody can send it, or make another one of it. */
export function isSpent({ body, bodyUsed, status }: Response): boolean {
  return bodyUsed || body?.locked === true || status === 0;
}

interface Parts {
  readonly body: ReadableStream;
  readonly init: ResponseInit;
}

/**
 * Absent when it has no body. A server may also have sent it already, for a middleware that didn't wait for the route, and
 * then some let nobody look at it.
 */
function takeApart(response: Response, isCopied: boolean): Parts | undefined {
  try {
    // First, since the responses of some servers forget what was set later once somebody reads their body.
    const { headers } = response;
    const { body, status, statusText } = isCopied ? response.clone() : response;
    return body === null || body.locked
      ? undefined
      : { body, init: { status, statusText, headers } };
  } catch {
    return undefined;
  }
}

/** It finds the type and the length of a finished body only when it sends the very answer that the app has made. */
function isOnBun(): boolean {
  return "Bun" in globalThis;
}
