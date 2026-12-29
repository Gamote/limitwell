import { Exchange, RequestField } from "@limitwell/http";
import type { Request, Response } from "express";

const allExchanges = new RequestField<ExpressExchange>("limitwell.exchange");

class ExpressExchange extends Exchange {
  /** Express tells nobody that a route has ended with an error, but it answers with the status of one. */
  override get wasStopped(): boolean {
    return this.callerLeft && this.status >= 500;
  }
}

/** All limiters of an app look at the same exchange. */
export function openExchange(request: Request, response: Response): Exchange {
  const known = allExchanges.get(request);
  if (known !== undefined) return known;
  // Whether a body was read before or is read below, no limit waits for it.
  const exchange = new ExpressExchange(request, response, false);
  allExchanges.set(request, exchange);
  return exchange;
}
