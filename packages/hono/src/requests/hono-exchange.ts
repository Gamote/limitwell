import type { ServerResponse } from "node:http";
import { allShown, isSpent, RequestField, WebExchange } from "@limitwell/http";
import type { Context } from "hono";

const allExchanges = new RequestField<HonoExchange>("limitwell.exchange");

/** The header of `RESPONSE_ALREADY_SENT`, with which a route on Node says that it writes the answer by itself. */
const ALREADY_SENT = "x-hono-already-sent";

/** So Deno answers when it opens a WebSocket. On Node and Bun, Hono sees a 200. */
const SWITCHING_PROTOCOLS = 101;

export class HonoExchange extends WebExchange {
  readonly #context: Context;
  /** Set at the end, since Hono leaves out what is set before for a route that makes its own `Response`. */
  readonly #headers = new Map<string, string>();

  constructor(context: Context) {
    super();
    this.#context = context;
  }

  protected override get signal(): AbortSignal | undefined {
    return this.#context.req.raw.signal;
  }

  /** Hono runs the route of a `GET` for it, and leaves out the body. */
  protected override get wantsBody(): boolean {
    return this.#context.req.method !== "HEAD";
  }

  override get status(): number {
    return readStatus(this.#context) ?? 200;
  }

  showHeader(name: string, value?: string | number): void {
    if (value === undefined) this.#headers.delete(name);
    else this.#headers.set(name, String(value));
  }

  /** Whatever the first limiter of the request limits has ended. */
  async finish(): Promise<void> {
    const c = this.#context;
    const status = readStatus(c);
    const canSend = status !== undefined || !c.finalized;
    if (status !== undefined) allShown.get(c)?.hideFromRedirect(status);
    // A WebSocket opens only with the very answer that the server has made for it.
    if (canSend && status !== SWITCHING_PROTOCOLS) this.#writeHeaders();
    // An app may run a limiter once more by hand, for the same request.
    allExchanges.forget(c);
    const res = status === undefined ? undefined : c.res;
    const sent = await this.answer(res, (one) => whenWritten(c, one));
    if (sent === res) return;
    // Or Hono would take the headers of the one before again.
    c.res = undefined;
    c.res = sent;
  }

  #writeHeaders(): void {
    const c = this.#context;
    for (const [name, value] of this.#headers) {
      if (c.finalized && (trySet(c.res.headers, name, value) || isSpent(c.res))) continue;
      c.header(name, value);
    }
  }
}

/** All limiters that a request meets on its way look at the same exchange. */
export function findExchange(context: Context): HonoExchange | undefined {
  return allExchanges.get(context);
}

export function openExchange(context: Context): HonoExchange {
  const exchange = new HonoExchange(context);
  allExchanges.set(context, exchange);
  return exchange;
}

/**
 * Absent before there is an answer, since Hono would make one for whoever looks. And absent when a middleware above has
 * answered without waiting for the route, and the server lets nobody look at what it has sent.
 */
function readStatus(c: Context): number | undefined {
  if (!c.finalized) return undefined;
  try {
    return c.res.status;
  } catch {
    return undefined;
  }
}

/** An ordinary route answers with a body, also to somebody who asks for a WebSocket. */
export function hasOpenedWebSocket(c: Context): boolean {
  const status = readStatus(c);
  if (status !== 200) return status === SWITCHING_PROTOCOLS;
  try {
    return c.res.body === null;
  } catch {
    return false;
  }
}

/** Those of an answer from `fetch` can't be changed. */
function trySet(headers: Headers, name: string, value: string): boolean {
  try {
    headers.set(name, value);
    return true;
  } catch {
    return false;
  }
}

/** Answers with whether the app has ended the answer that it writes by itself. Absent where Hono sends it. */
function whenWritten({ env }: Context, res: Response): Promise<boolean> | undefined {
  const { outgoing } = (env ?? {}) as { readonly outgoing?: ServerResponse };
  if (outgoing === undefined || !res.headers.has(ALREADY_SENT)) return undefined;
  if (outgoing.destroyed) return Promise.resolve(outgoing.writableEnded);
  return new Promise((resolve) => {
    outgoing.once("close", () => resolve(outgoing.writableEnded));
  });
}
