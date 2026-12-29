import { allShown, isCallerLeftError, isResponse, isSpent, WebExchange } from "@limitwell/http";
import { after, type NextRequest } from "next/server.js";

export class NextExchange extends WebExchange {
  readonly #request: NextRequest;
  readonly #headers = new Map<string, string>();
  #given: unknown;
  #response: Response | undefined;
  /** What Next.js answers for an error of the handler. */
  #thrown: Response | undefined;
  #endAfter: ((givenBack: Promise<unknown>) => void) | undefined;

  constructor(request: NextRequest) {
    super();
    this.#request = request;
  }

  protected override get signal(): AbortSignal {
    return this.#request.signal;
  }

  /** Next.js runs the handler of `GET` for it, and leaves out the body. */
  protected override get wantsBody(): boolean {
    return this.#request.method !== "HEAD";
  }

  override get status(): number {
    return this.judged.status;
  }

  /** What the caller gets, for `failed` of the app. Without a response, Next.js answers with an error. */
  get judged(): Response {
    return this.#thrown ?? this.#response ?? new Response(null, { status: 500 });
  }

  /** Is it a server action that a page has called? */
  get isForAction(): boolean {
    return this.#request.headers.has("next-action");
  }

  setResponse(given: unknown): void {
    this.#given = given;
    this.#response = isResponse(given) ? given : undefined;
  }

  setThrown(error: unknown): void {
    this.#thrown = readThrownAnswer(error) ?? new Response(null, { status: 500 });
  }

  /** Has the handler stopped at the signal of its limit, as it should? Nobody waits for an answer then. */
  hasStoppedInTime(error: unknown): boolean {
    return this.callerLeft && isCallerLeftError(error);
  }

  showHeader(name: string, value?: string | number): void {
    if (value === undefined) this.#headers.delete(name);
    else this.#headers.set(name, String(value));
  }

  /** Some hosts stop an app as soon as its answer is out. This keeps it awake until the store has its places back. */
  override startHolding(): void {
    const givenBack = new Promise((resolve) => {
      this.#endAfter = resolve;
    });
    try {
      after(givenBack);
    } catch {
      // Outside of Next.js, as in a test, and on a host that has nothing to keep awake.
    }
  }

  override stopHolding(givenBack: readonly Promise<unknown>[]): void {
    this.#endAfter?.(Promise.all(givenBack));
  }

  /** Everything that is limited has ended. Gives what Next.js is to get. Without anything, `proxy.ts` lets the request go on. */
  finish(): unknown {
    const response = this.#response;
    if (response === undefined) return this.answer() ?? this.#given;
    allShown.get(this.#request)?.hideFromRedirect(response.status);
    return this.answer(this.#headers.size === 0 ? response : addHeaders(response, this.#headers));
  }
}

function addHeaders(response: Response, added: ReadonlyMap<string, string>): Response {
  const { body, status, statusText } = response;
  // Without a body it may be one that the app keeps and sends again.
  if (body !== null && setHeaders(response.headers, added)) return response;
  // Next.js can't send this either, and says why.
  if (isSpent(response)) return response;
  const headers = new Headers(response.headers);
  setHeaders(headers, added);
  return new Response(body, { status, statusText, headers });
}

/** Those of an answer from `fetch` can't be changed. */
function setHeaders(headers: Headers, added: ReadonlyMap<string, string>): boolean {
  try {
    for (const [name, value] of added) headers.set(name, value);
    return true;
  } catch {
    return false;
  }
}

const REDIRECT = /^NEXT_REDIRECT;[^;]*;(.*);([2-5]\d\d);$/s;
const REFUSAL = /^NEXT_HTTP_ERROR_FALLBACK;([2-5]\d\d)$/;

/** `redirect()`, `notFound()`, `forbidden()` and `unauthorized()` are answers, although they are thrown. */
export function readThrownAnswer(error: unknown): Response | undefined {
  const digest = String((error as { readonly digest?: unknown } | undefined)?.digest);
  const [, status] = REFUSAL.exec(digest) ?? [];
  if (status !== undefined) return new Response(null, { status: Number(status) });
  const [, location = "", moved] = REDIRECT.exec(digest) ?? [];
  if (moved === undefined) return undefined;
  return new Response(null, { status: Number(moved), headers: { location } });
}
