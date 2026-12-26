import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import { hasClosed, Traffic, whenClosed } from "./connection.js";
import { isUpgrade, type NodeRequest } from "./request.js";
import { isStream, SentStreams } from "./sent-streams.js";
import { type Places, SlowBody } from "./slow-body.js";
import { wrapMethod } from "./wrap-method.js";

/** For a framework that has no limit of its own. */
const KEPT_OF_A_BODY = 1_048_576;

const LOOK_FOR_RESET_EVERY_MS = 30_000;
/** `NGHTTP2_STREAM_STATE_IDLE`, which a stream that has begun shows once both sides are through with it. */
const FORGOTTEN = 1;

type RawMethod = (...all: unknown[]) => unknown;

/**
 * A request and its answer: how far they are, and whether somebody still waits. All limiters of an app look at the same
 * one.
 *
 * A framework that lets an app do more with an answer than Node does has a class of its own for that. It says when the app
 * has answered (`beginAnswer`, `isTakenOver`), and when code of the app waits for that in vain (`isAwaitedInVain`). It
 * does so from the arrival of a request on, since an app may ask at any time what the request holds. Without that class,
 * an answer counts from the moment in which Node sends its headers.
 */
export class Exchange {
  /** One of the limiters has refused the request, so nothing was tried. */
  wasRefused = false;
  /** Does the framework read a body of this request before the handler runs? */
  readonly readsBody: boolean;
  readonly #request: NodeRequest;
  /** Over HTTP/1.1, `undici` takes it off a request when it has sent the body on, as for a proxy. */
  readonly #socket: Socket;
  readonly #response: ServerResponse;
  #streams: SentStreams | undefined;
  /** Not a list. V8 may keep a list past its request, and with it everything that the list leads to. */
  #whenChanged: (() => void) | undefined;
  #isWatching = false;
  #isListening = false;
  #hasLeft = false;
  #isOver = false;
  /** How often the app has answered. An error handler may take an answer back, and send the request on. */
  #answers = 0;
  #isWorkedOut = false;
  /** The status that went out. The app may still set another one afterwards, for nobody. */
  #sentStatus: number | undefined;
  /** The status of an answer that was ready only after the caller had left. */
  #unseenStatus: number | undefined;
  #isAbandoned = false;
  #wasStopped = false;
  #isRefusedByFramework = false;
  #hasTimedOut = false;
  #handlerOutlastedCaller = false;
  #isHandlerThrough = false;
  /** How many limiters hold something for the request. */
  #holding = 0;

  constructor(request: NodeRequest, response: ServerResponse, readsBody: boolean) {
    this.#request = request;
    // A hook that ran before may have sent the body on already. If the answer then waits behind another one, it has no
    // connection yet either, and nobody sees its caller leave.
    this.#socket = request.socket ?? response.socket ?? makeIdleSocket();
    this.#response = response;
    this.readsBody = readsBody;
  }

  /** The framework has nothing to do with the answer any more: the app writes it by itself, or it is written already. */
  get isTakenOver(): boolean {
    return false;
  }

  /** What the answer is made of, as far as it comes piece by piece. Known only while a limiter holds something. */
  get streams(): SentStreams {
    this.#streams ??= new SentStreams(this, () => this.tell());
    return this.#streams;
  }

  get status(): number {
    return this.#sentStatus ?? this.#response.statusCode;
  }

  /** Such as a WebSocket. Its answer is the connection, and whoever has that was let in. */
  get isUpgrade(): boolean {
    return isUpgrade(this.#request);
  }

  /** The connection closed before the answer had been handed over to it. */
  get callerLeft(): boolean {
    this.#look();
    return this.#hasLeft;
  }

  /** The answer was handed over to the connection, or nobody is there any more to take it. */
  get isOver(): boolean {
    this.#look();
    return this.#isOver;
  }

  /** The app has answered. Hooks behind the answer may still change it. */
  get isAnswered(): boolean {
    return this.#answers > 0 || this.isWorkedOut;
  }

  /** The status of the answer stands. Its body may still be on its way. */
  get isWorkedOut(): boolean {
    return this.#isWorkedOut || this.#response.headersSent;
  }

  /** Nobody waited for an answer any more, so no later hook and no handler runs. */
  get isAbandoned(): boolean {
    return this.#isAbandoned;
  }

  /**
   * A hook, a parser or the handler ended with an error after the caller had left, perhaps because its signal said so. An
   * error behind an answer that was ready only after the caller had left isn't meant, once the handler is through: the
   * framework takes the lost caller for one.
   */
  get wasStopped(): boolean {
    return this.#wasStopped;
  }

  /** The framework itself found something wrong with the request, such as broken JSON or a body that doesn't fit its schema. */
  get isRefusedByFramework(): boolean {
    return this.#isRefusedByFramework;
  }

  /** The framework has answered because the app took too long. A hook or a parser may still be at work. */
  get hasTimedOut(): boolean {
    return this.#hasTimedOut;
  }

  /** The handler was still at work when its caller left, and has ended since. */
  get handlerOutlastedCaller(): boolean {
    return this.#handlerOutlastedCaller;
  }

  /** Code of the app waits until the answer is out, and nobody will ever tell it. */
  get isAwaitedInVain(): boolean {
    return false;
  }

  /** The code that waited went on although nobody has answered yet. The answer is still to come. */
  get isStillToBeAnswered(): boolean {
    return false;
  }

  /** All of the body was read. Over HTTP/2, Node says so of an unread one too when its caller leaves. */
  get isBodyRead(): boolean {
    return this.#request.readableEnded;
  }

  /** Nothing more of the request can be read. */
  get isRequestGone(): boolean {
    return this.#request.destroyed;
  }

  /**
   * What nobody has read of the body goes with the caller, and who still wants to read it waits for ever. That is so for
   * all of `body` when it comes from the connection itself.
   */
  hasLostBody(body?: Readable): boolean {
    if (!this.isOver || !this.readsBody) return false;
    return body === this.#request || !this.isBodyRead;
  }

  startHolding(): void {
    this.#holding += 1;
    if (this.#holding === 1) this.#response.on("pipe", (stream) => this.streams.watchPiped(stream));
  }

  stopHolding(): void {
    this.#holding -= 1;
    if (this.#holding === 0) this.#streams?.stopWatching();
  }

  /** Gives places back while the body takes its time. */
  watchBody(places: Places): SlowBody {
    return new SlowBody(this.#request, this.#response, this.bodyLimit, places);
  }

  /** What the app sends, or a hook of it instead. */
  watchSent(payload: unknown): void {
    if (this.#holding > 0) this.streams.watch(payload);
    // When a stream breaks, the framework closes the connection, and afterwards that looks like a caller who has left.
    else if (isStream(payload)) this.watch();
  }

  /** Calls from now on whenever something of this has changed, also when the connection closes. */
  onChange(listener: () => void): void {
    this.#listen();
    const before = this.#whenChanged;
    this.#whenChanged =
      before === undefined
        ? listener
        : () => {
            before();
            listener();
          };
  }

  /**
   * Sees from now on what happens to the answer, which takes methods of ours on it. Without this, somebody who looks still
   * finds out whether the answer is out, and until then whether the connection has closed. That is enough where nothing is
   * held and the answer is no stream.
   */
  watch(): void {
    if (this.#isWatching) return;
    this.#look();
    this.#isWatching = true;
    this.#watchEnd();
  }

  /** The handler has ended, or has nothing left to do but to wait for the reply. */
  endHandler({ hasThrown } = { hasThrown: false }): void {
    this.#handlerOutlastedCaller ||= this.callerLeft;
    // One that throws behind its own answer may have learned only then that an attempt failed, so its error counts.
    if (this.#isHandlerThrough || (hasThrown && this.isAnswered)) return;
    this.#isHandlerThrough = true;
    // It may have changed the status while its stream was on the way.
    if (this.#unseenStatus !== undefined) this.#unseenStatus = this.status;
  }

  /** The framework was given an error to answer with, of its own or of the app. */
  meetError({ isOfFramework, isTimeout }: { isOfFramework: boolean; isTimeout: boolean }): void {
    const isForNobody = this.#isHandlerThrough && this.#unseenStatus !== undefined;
    this.#wasStopped ||= this.callerLeft && !isForNobody;
    // An error that breaks a success off tells the caller as much as a refusal does, so its own status counts.
    if (this.status < 400) this.#sentStatus = undefined;
    // When its answer fails once more, the framework only destroys it, which nobody sees otherwise.
    if (this.callerLeft) this.watch();
    this.#isRefusedByFramework ||= isOfFramework;
    this.#hasTimedOut ||= isTimeout;
  }

  /** Every hook behind the answer has run. The framework may send nothing of it to a caller who has left. */
  workOut(): void {
    if (!this.#isWorkedOut && this.callerLeft) this.#unseenStatus = this.status;
    this.#isWorkedOut = true;
    if (this.#isOver) this.tell();
  }

  /** To be called before anybody answers, by whoever judges the answer later. */
  keepSentStatus(): void {
    const response = this.#response;
    response.writeHead = wrapMethod(response.writeHead, (writeHead) => (...all) => {
      const given = Reflect.apply(writeHead, response, all);
      // A hook of the app may hold the head back, and over HTTP/2, a second one changes nothing once the first is out.
      if (response.headersSent && !this.callerLeft) this.#sentStatus ??= response.statusCode;
      return given;
    });
  }

  /** Asks with the status of the app's answer, and not with the one that was set afterwards, for nobody. */
  judge(ask: () => boolean): boolean {
    const status = this.#sentStatus ?? this.#unseenStatus;
    if (status === undefined) return ask();
    const response = this.#response;
    const { statusCode } = response;
    response.statusCode = status;
    const failed = ask();
    response.statusCode = statusCode;
    return failed;
  }

  /** Nothing of the answer waits for the app any more, only for a caller who may read it slowly. */
  handOver(): void {
    this.#look();
    this.#isWorkedOut = true;
    this.#isOver = true;
    this.tell();
  }

  /** The request goes no further, since nobody waits for its answer. */
  abandon(): void {
    this.#isAbandoned = true;
    this.tell();
  }

  /** Node leaves the connection of a WebSocket that never opened to the app, and it would stay open for ever. */
  closeRefusedUpgrade(): void {
    if (this.isUpgrade) this.#response.once("finish", () => this.#socket.destroySoon());
  }

  /**
   * Answers with a function that says whether bytes of the request or of its answer have moved since its last call. While
   * the handler is silent, those of others on the connection don't count.
   */
  watchTraffic(): () => boolean {
    const traffic = new Traffic(this.#socket);
    return () => {
      const bodyArrives = this.readsBody && !this.#request.complete;
      const isOnItsWay = bodyArrives || this.#response.headersSent || this.isTakenOver;
      return traffic.hasMoved() && isOnItsWay && !this.isOver;
    };
  }

  /** Answers with a function that says whether the app has answered since now. */
  watchAnswers(): () => boolean {
    this.watch();
    const before = this.#answers;
    return () => this.#answers > before || this.isWorkedOut;
  }

  /** The most bytes of a body that are kept in memory while its request has no place. */
  protected get bodyLimit(): number {
    return KEPT_OF_A_BODY;
  }

  /** The app sends something now. */
  beginAnswer(payload: unknown): void {
    this.#answers += 1;
    this.watchSent(payload);
  }

  /**
   * Over HTTP/2, Node says that an answer went out, or that a caller has reset the request without an error in the middle of
   * it, only when it is through with the body as well. The rest of that may never come. This tells it in such a case, if the
   * request holds something. Answers with a function that stops it.
   */
  protected whenAnsweredBeforeBody(tell: () => void): () => void {
    if (!("stream" in this.#request) || this.#holding === 0) return () => undefined;
    const { stream, method } = this.#request;
    // Most requests bring no body, or one that was read before their handler ran. Node tells the end of those by itself.
    if (stream.endAfterHeaders || stream.readableEnded) return () => undefined;
    const isHead = method === "HEAD";
    let timer: NodeJS.Timeout | undefined;
    let isWaiting = true;
    const isStuck = () =>
      // Without an answer, it is the caller who has left. And a request that was destroyed never says that it was read.
      this.#response.writableEnded &&
      !stream.readableEnded &&
      // Node closes a stream by itself whose body nobody has touched, but not after a HEAD that still has one to come.
      ((isHead && !stream.state.remoteClose) || stream.readableFlowing !== null);
    const look = () => {
      if (isStuck()) tell();
    };
    const lookForReset = () => {
      if (!isWaiting || timer !== undefined || !isStuck()) return;
      timer = setInterval(() => {
        // Not `closed`: an app may close the stream to end the upload, and its answer still goes out then.
        const isForgotten = stream.state.state === FORGOTTEN;
        if (isForgotten || stream.destroyed) clearInterval(timer);
        if (isForgotten) tell();
      }, LOOK_FOR_RESET_EVERY_MS).unref();
    };
    // Of an answer to a HEAD, `finish` tells when the request arrives.
    this.onChange(isHead ? () => setImmediate(look) : lookForReset);
    stream.once("finish", look);
    return () => {
      isWaiting = false;
      clearInterval(timer);
      stream.off("finish", look);
    };
  }

  /** The connection has closed, perhaps for the second time. */
  protected afterClose(): void {}

  /** To be called whenever something has changed that only the framework sees. */
  protected tell(): void {
    this.#whenChanged?.();
  }

  #listen(): void {
    if (this.#isListening) return;
    this.watch();
    this.#isListening = true;
    const close = () => this.#close();
    const response = this.#response;
    const forget = whenClosed(this.#request, this.#socket, close);
    if (response.destroyed) close();
    response.on("close", () => {
      forget();
      close();
    });
  }

  #look(): void {
    if (this.#isOver) return;
    if (!this.#isWatching && this.#response.writableEnded) this.#isOver = true;
    else if (!hasClosed(this.#request, this.#socket)) return;
    else if (this.#isListening) this.#leave();
    else this.#close();
  }

  /** Whoever listens is told by the event, which may come later than somebody who looks. */
  #leave(): void {
    this.#hasLeft = true;
    this.#isOver = true;
    if ("stream" in this.#request) this.#keepUnseenStatus();
  }

  /** Over HTTP/2, Node forgets the status that an app writes by itself for a caller who has left. */
  #keepUnseenStatus(): void {
    const response = this.#response;
    response.writeHead = wrapMethod(response.writeHead, (writeHead) => (status, ...more) => {
      // The first status stands, as for a caller who stays. One that no answer can have is left to Node.
      if (!this.isWorkedOut && status >= 200 && status < 600) {
        response.statusCode = status;
        this.#isWorkedOut = true;
      }
      return Reflect.apply(writeHead, response, [status, ...more]);
    });
  }

  #close(): void {
    if (!this.#isOver) this.#leave();
    this.tell();
    this.afterClose();
  }

  /** No event tells that everything was handed over: `finish` waits for a caller who reads slowly. */
  #watchEnd(): void {
    const response = this.#response as unknown as Record<"end" | "destroy", RawMethod>;
    response.end = wrapMethod(response.end, (end) => (...all) => {
      const given = end.apply(response, all);
      this.handOver();
      return given;
    });
    // A framework destroys an answer that fails on its way. Node destroys those that wait behind another one on a
    // connection that has closed, before it tells anybody that it has.
    response.destroy = wrapMethod(response.destroy, (destroy) => (...all) => {
      if (this.#socket.destroyed && !this.#hasLeft) this.#close();
      else this.handOver();
      return destroy.apply(response, all);
    });
  }
}

/** One that never closes, and on which nothing moves. */
function makeIdleSocket(): Socket {
  const { Socket } = process.getBuiltinModule("node:net");
  return new Socket();
}
