import type { CallerExamples } from "../callers/callers.js";
import type { AddressSource } from "../callers/watch-address.js";

/** What an app of this framework writes, for errors and notices. */
export interface Advice extends CallerExamples {
  /** A `failed` that finds the answers with this status. */
  failed(status: number): string;
  /** A `refuse` that answers. */
  readonly refuse: string;
  /** What sends an answer. */
  readonly send: string;
  /** What to do when a function for the cost reads what isn't there yet. */
  readonly costNeedsMore: string;
  /** What to do when a sign-in runs after the check. Absent where nothing of a request can tell. */
  readonly signInFirst?: string;
  /** What to do when a password is checked before the limit. Absent where nothing of a request can tell. */
  readonly limitFirst?: string;
  /** Why nobody saw when the work behind an answer ended, when its place went, and what to do. */
  describeUnseenEnd(end: UnseenEnd): string;
}

/** For every framework: a stream comes from Node, and the request holds a signal everywhere. */
export const STREAM_BROKE_OFF =
  "its answer was a stream that broke off, and nobody could see when the work behind it ended, so its place went 30 seconds later. Send the stream that does the work, such as `Readable.from(rows())`. Join streams with `pipeline` of node:stream, not with `pipe`, which leaves the first one open. End a stream that you write into yourself when the caller leaves. Stop the source of a web stream with `limiter.held(request).signal`";

export interface UnseenEnd {
  /** The limits don't know the route, and so not when its handler ends. */
  readonly isRouteUnknown: boolean;
  /** Its answer was a stream that nobody saw end. */
  readonly isOfStream: boolean;
  readonly callerLeft: boolean;
}

/** The answer to a request that was refused, to be sent as JSON of this type. */
export interface Refusal {
  readonly status: number;
  readonly type: string;
  readonly body: Readonly<Record<string, unknown>>;
}

/**
 * What a framework does for a request. `request` and `reply` are its own: here they are only handed on, to it and to the
 * functions of the app.
 */
export interface Framework {
  readonly advice: Advice;
  /** Such as `GET /things`, for notices. */
  routeName(request: object): string;
  /** The address that it has for a request, for a caller whom nobody has named. Undefined when there is none any more. */
  readAddress(request: object): string | undefined;
  /** Where that address comes from. */
  readAddressSource(request: object): AddressSource;
  /** Does the address lead nowhere? */
  isNotFound(request: object): boolean;
  /** Without a value the header goes. */
  setHeader(reply: object, name: string, value?: string | number): void;
  /** Sends a refusal. */
  send(reply: object, answer: Refusal): void;
  /** Sends what `refuse` of the app has returned, if that is an answer. Absent where an app sends its answers by itself. */
  takeAnswer?(reply: object, returned: unknown): boolean;
  /**
   * Hands an error to whatever answers errors in this app. It must not throw, since it is also called while no function of
   * the framework runs: when the caller of a slow body has left, or the store fails for it.
   */
  fail(reply: object, error: unknown): void;
  /**
   * Is what a handler gives back sent as its answer? Not where a handler answers only through its reply. After a caller has
   * left, the place of a handler that gave a value waits for that answer.
   */
  readonly sendsWhatHandlersGive: boolean;
}
