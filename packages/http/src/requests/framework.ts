import type { AddressSource, ProxySetting } from "../callers/watch-address.js";

/**
 * What a framework does for a request. `request` and `reply` are its own: here they are only handed on, to it and to the
 * functions of the app.
 */
export interface Framework {
  /** Such as `GET /things`, for notices. */
  routeName(request: object): string;
  /** The address that it has for a request, for a caller whom nobody has named. Undefined when there is none any more. */
  readAddress(request: object): string | undefined;
  /** Where that address comes from. */
  readAddressSource(request: object): AddressSource;
  readonly proxySetting: ProxySetting;
  /** Does the address lead nowhere? */
  isNotFound(request: object): boolean;
  /** Without a value the header goes. */
  setHeader(reply: object, name: string, value?: string | number): void;
  /** Sends this text as it is. Nothing of the app that writes other answers may change it. */
  send(reply: object, answer: { status: number; type: string; body: string }): void;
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
