import { type Exchange, RequestField, StatusExchange, watchCalls } from "@limitwell/http";
import type { Request, Response } from "express";

const allExchanges = new RequestField<ExpressExchange>("limitwell.exchange");

class ExpressExchange extends StatusExchange {
  readonly #response: Response;
  #isEndedWithoutAnswer = false;

  constructor(request: Request, response: Response) {
    // Whether a body was read before or is read below, no limit waits for it.
    super(request, response, false);
    this.#response = response;
  }

  override get wasStopped(): boolean {
    return super.wasStopped || (this.#isEndedWithoutAnswer && !this.isStatusSent);
  }

  /** With these, Express reads a file first and answers later, also with an error when it can't be read. */
  override watchAnswers(): () => boolean {
    const hasAnswered = super.watchAnswers();
    const isToCome = watchCalls(this.#response, ["render", "sendFile"]);
    return () => isToCome() || hasAnswered();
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
