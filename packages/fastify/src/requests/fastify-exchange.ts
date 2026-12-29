import {
  bringsBody,
  NodeExchange,
  RequestField,
  tellAnsweredBeforeBody,
  wrapMethod,
} from "@limitwell/http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { readError } from "./read-error.js";

type Then = FastifyReply["then"];

/** Absent when no limiter has met the request. */
export const allExchanges = new RequestField<FastifyExchange>("limitwell.exchange");

/** A request and its answer in Fastify, where hooks may change what is sent, and code of the app can wait for the reply. */
export class FastifyExchange extends NodeExchange {
  readonly #request: FastifyRequest;
  readonly #reply: FastifyReply;
  /** How many pieces of code stand at `await reply`. */
  #waiting = 0;
  /** Nothing more goes over the connection. */
  #isClosed = false;
  /** Whoever still waits for the reply waits for ever. */
  #isLeftBehind = false;
  /** Code behind `await reply` went on because the caller left, and not because of an answer. */
  #wentOnUnanswered = false;

  constructor(request: FastifyRequest, reply: FastifyReply) {
    super(request.raw, reply.raw, readsBody(request));
    this.#request = request;
    this.#reply = reply;
  }

  /** The app writes the answer on `reply.raw`, or it is written already. */
  override get isTakenOver(): boolean {
    return this.#reply.sent;
  }

  /** Fastify goes on behind `await reply` when the whole answer went out, and never when a stream of the app broke. */
  override get isAwaitedInVain(): boolean {
    return this.#waiting > 0 && this.#isLeftBehind;
  }

  /**
   * Before 5.12.9, Fastify goes on behind `await reply` also when the caller left before anybody had answered. So a
   * handler ends there although what it left the answer to still works, and the hook behind one that answers runs.
   */
  override get isStillToBeAnswered(): boolean {
    return this.#wentOnUnanswered && !this.isAnswered && !this.isTakenOver;
  }

  /**
   * If the handler that gave this ends too early in this way, Fastify sends an empty answer in the same turn. Nobody is
   * there to take it, and it would pass for the one that is still to come.
   */
  leaveOutEmptyAnswer(given: unknown): void {
    const { then } = Object(given);
    if (typeof then !== "function") return;
    const leaveOut = () => {
      if (!this.isStillToBeAnswered) return;
      const reply = this.#reply;
      let isSameTurn = true;
      reply.send = wrapMethod(
        reply.send,
        (send) => (payload?: unknown) =>
          isSameTurn && payload === undefined ? reply : send.call(reply, payload),
      );
      setImmediate(() => {
        isSameTurn = false;
      });
    };
    then.call(given, leaveOut, leaveOut);
  }

  /** Read only when it is needed, since Fastify makes these options anew each time. */
  protected override get bodyLimit(): number {
    return this.#request.routeOptions.bodyLimit;
  }

  protected override afterClose(): void {
    this.#isClosed = true;
    if (this.#waiting > 0) this.#lookAgain();
  }

  /**
   * What the app sends goes to its hooks first. They may take their time, and when one of them fails, no later hook hears
   * of it.
   */
  override beginAnswer(payload: unknown): void {
    // Before the hooks for errors, since one of the app may take its time.
    if (payload instanceof Error) this.meetError(readError(payload));
    super.beginAnswer(payload);
  }

  /** Code of the app stands at `await reply`, or has given the reply back. */
  wait(then: Then, ...[goOn, fail]: Parameters<Then>): void {
    this.#waiting += 1;
    this.endHandler();
    let isWaiting = true;
    const stopWaiting = (next: () => void) => {
      if (!isWaiting) return;
      isWaiting = false;
      this.#waiting -= 1;
      stopLooking();
      next();
    };
    const goOnNow = () =>
      stopWaiting(() => {
        this.#wentOnUnanswered = this.callerLeft && !this.isAnswered;
        goOn();
      });
    const stopLooking = this.isHolding
      ? tellAnsweredBeforeBody(this.#request.raw, this.#reply.raw, {
          onChange: (listener) => this.onChange(listener),
          tell: goOnNow,
        })
      : () => undefined;
    // Without one, Fastify writes the error into its log, and nobody goes on.
    then.call(this.#reply, goOnNow, fail && ((error) => stopWaiting(() => fail(error))));
    if (this.#isClosed) this.#lookAgain();
  }

  /** Once Fastify has had the time to go on behind `await reply`, if it ever will. */
  #lookAgain(): void {
    setImmediate(() => {
      this.#isLeftBehind = true;
      this.tell();
    });
  }
}

/** All limiters of an app look at the same exchange. */
export function openExchange(request: FastifyRequest, reply: FastifyReply): FastifyExchange {
  const known = allExchanges.get(request);
  if (known !== undefined) return known;
  if ((reply as WatchedReply)[isWatched]?.() === false) watchReplies(Object.getPrototypeOf(reply));
  const exchange = new FastifyExchange(request, reply);
  allExchanges.set(request, exchange);
  return exchange;
}

const isWatched = Symbol("limitwell.watched");

type WatchedReply = FastifyReply & { [isWatched]?: () => boolean };

/** Without anything on them that is its own, an app gets the replies that all apps of the process share. */
export function askForOwnReplies(app: FastifyInstance): void {
  if (!app.hasReplyDecorator(isWatched)) app.decorateReply(isWatched, () => false);
}

/**
 * An app may ask at any time what a request holds. By then it may have answered, or wait for the reply, and nothing tells
 * that afterwards. So all replies of an app tell it from the start, by methods that they share.
 */
function watchReplies(replies: WatchedReply): void {
  const { send, then } = replies;
  replies.send = function (this: FastifyReply, payload?: unknown) {
    allExchanges.get(this.request)?.beginAnswer(payload);
    return send.call(this, payload);
  };
  // biome-ignore lint/suspicious/noThenProperty: a reply can be awaited, and nothing else tells that somebody does
  replies.then = function (this: FastifyReply, goOn, fail) {
    const exchange = allExchanges.get(this.request);
    if (exchange === undefined) then.call(this, goOn, fail);
    else exchange.wait(then, goOn, fail);
  };
  replies[isWatched] = () => true;
}

/**
 * Before 5.12.9, Fastify goes on behind `await reply` when the caller leaves, and answers with nothing in place of a
 * handler that would still answer.
 */
export function goesOnTooEarly({ version }: Pick<FastifyInstance, "version">): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/).map(Number);
  // `localeCompare` could do it too, but makes Node load its language data at every start.
  return major * 1e6 + minor * 1e3 + patch < 5_012_009;
}

/** Will Fastify read a body of this request before its handler? It never does for a GET, whatever its caller sends. */
function readsBody({ method, raw }: FastifyRequest): boolean {
  return method !== "GET" && method !== "HEAD" && bringsBody(raw);
}
