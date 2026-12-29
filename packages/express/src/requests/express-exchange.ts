import { Exchange, RequestField, wrapMethod } from "@limitwell/http";
import type { Request, Response } from "express";

const allExchanges = new RequestField<ExpressExchange>("limitwell.exchange");

class ExpressExchange extends Exchange {
  readonly #response: Response;
  #isEndedWithoutAnswer = false;

  constructor(request: Request, response: Response) {
    // Whether a body was read before or is read below, no limit waits for it.
    super(request, response, false);
    this.#response = response;
  }

  /**
   * Express tells nobody that a route has ended with an error, and an app may answer with any status for it. So whatever
   * came only after the caller had left has to be a success, or nobody knows how the attempt ended.
   */
  override get wasStopped(): boolean {
    if (!this.callerLeft || this.isStatusSent) return false;
    return this.status >= 400 || this.#isEndedWithoutAnswer;
  }

  /** Many routes answer nobody when their caller has left. That says something only where the route is for attempts. */
  override get isSilenceFailure(): boolean {
    return this.isForAttempts;
  }

  /** A WebSocket never answers. Its work is over with its connection. */
  override get isTakenOver(): boolean {
    return this.isUpgrade && this.callerLeft;
  }

  /** With these, Express reads a file first and answers later, also with an error when it can't be read. */
  override watchAnswers(): () => boolean {
    const hasAnswered = super.watchAnswers();
    const response = this.#response;
    let isToCome = false;
    const see =
      (send: (...all: never[]) => void) =>
      (...all: unknown[]) => {
        isToCome = true;
        Reflect.apply(send, response, all);
      };
    response.render = wrapMethod(response.render, see);
    response.sendFile = wrapMethod(response.sendFile, see);
    return () => isToCome || hasAnswered();
  }

  protected override beforeEnd(piece: unknown): void {
    const isEmpty = piece === undefined || piece === null || typeof piece === "function";
    if (isEmpty && this.status === 200 && !this.isWorkedOut && this.callerLeft)
      this.#isEndedWithoutAnswer = true;
  }
}

/** All limiters of an app look at the same exchange. */
export function openExchange(request: Request, response: Response): Exchange {
  const known = allExchanges.get(request);
  if (known !== undefined) return known;
  const exchange = new ExpressExchange(request, response);
  allExchanges.set(request, exchange);
  return exchange;
}
