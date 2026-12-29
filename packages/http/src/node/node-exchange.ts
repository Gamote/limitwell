import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import { Exchange, type Places } from "../web/exchange.js";
import { hasClosed, Traffic, whenClosed } from "./connection.js";
import { keepStatusForNobody } from "./http2.js";
import { isUpgrade, type NodeRequest } from "./request.js";
import { isStream, SentStreams } from "./sent-streams.js";
import { SlowBody } from "./slow-body.js";
import { wrapMethod } from "./wrap-method.js";

/** For a framework that has no limit of its own. */
const KEPT_OF_A_BODY = 1_048_576;

type RawMethod = (...all: unknown[]) => unknown;

/**
 * A request and its answer over Node.
 *
 * A framework that lets an app do more with an answer than Node does has a class of its own for that. It says when the app
 * has answered (`beginAnswer`, `isTakenOver`), and when code of the app waits for that in vain (`isAwaitedInVain`). It
 * does so from the arrival of a request on, since an app may ask at any time what the request holds. Without that class,
 * an answer counts from the moment in which Node sends its headers.
 */
export class NodeExchange extends Exchange {
  override readonly readsBody: boolean;
  readonly #request: NodeRequest;
  /** Over HTTP/1.1, `undici` takes it off a request when it has sent the body on, as for a proxy. */
  readonly #socket: Socket;
  readonly #response: ServerResponse;
  #streams: SentStreams | undefined;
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
  #wasStopped = false;
  #isRefusedByFramework = false;
  #hasTimedOut = false;
  #isHandlerLost = false;
  #handlerOutlastedCaller = false;
  #isHandlerThrough = false;
  /** How many limiters hold something for the request. */
  #holding = 0;

  constructor(request: NodeRequest, response: ServerResponse, readsBody: boolean) {
    super();
    this.#request = request;
    // A hook that ran before may have sent the body on already. If the answer then waits behind another one, it has no
    // connection yet either, and nobody sees its caller leave.
    this.#socket = request.socket ?? response.socket ?? makeIdleSocket();
    this.#response = response;
    this.readsBody = readsBody;
  }

  /** Known only while a limiter holds something. */
  override get streams(): SentStreams {
    this.#streams ??= new SentStreams(this, () => this.tell());
    return this.#streams;
  }

  override get status(): number {
    return this.#sentStatus ?? this.#response.statusCode;
  }

  override get isUpgrade(): boolean {
    return isUpgrade(this.#request);
  }

  override get callerLeft(): boolean {
    this.#look();
    return this.#hasLeft;
  }

  override get isOver(): boolean {
    this.#look();
    return this.#isOver;
  }

  override get isAnswered(): boolean {
    return this.#answers > 0 || this.isWorkedOut;
  }

  override get isWorkedOut(): boolean {
    return this.#isWorkedOut || this.#response.headersSent;
  }

  /**
   * A hook, a parser or the handler ended with an error after the caller had left, perhaps because its signal said so. An
   * error behind an answer that was ready only after the caller had left isn't meant, once the handler is through: the
   * framework takes the lost caller for one.
   */
  override get wasStopped(): boolean {
    return this.#wasStopped;
  }

  /** The status went out while the caller was still there. */
  protected get isStatusSent(): boolean {
    return this.#sentStatus !== undefined;
  }

  override get isRefusedByFramework(): boolean {
    return this.#isRefusedByFramework;
  }

  override get hasTimedOut(): boolean {
    return this.#hasTimedOut;
  }

  override get isHandlerLost(): boolean {
    return this.#isHandlerLost;
  }

  /** The handler was still at work when its caller left, and has ended since. */
  get handlerOutlastedCaller(): boolean {
    return this.#handlerOutlastedCaller;
  }

  /** Over HTTP/2, Node says so of an unread one too when its caller leaves. */
  override get isBodyRead(): boolean {
    return this.#request.readableEnded;
  }

  override get isRequestGone(): boolean {
    return this.#request.destroyed;
  }

  override hasLostBody(body?: object): boolean {
    if (!this.isOver || !this.readsBody) return false;
    return body === this.#request || !this.isBodyRead;
  }

  get isHolding(): boolean {
    return this.#holding > 0;
  }

  override startHolding(): void {
    this.#holding += 1;
    if (this.#holding === 1) this.#response.on("pipe", (stream) => this.watchPiped(stream));
  }

  override stopHolding(): void {
    this.#holding -= 1;
    if (this.#holding === 0) this.#streams?.stopWatching();
  }

  override watchBody(places: Places): SlowBody {
    return new SlowBody(this.#request, this.#response, this.bodyLimit, places);
  }

  /** What the app sends, or a hook of it instead. */
  watchSent(payload: unknown): void {
    if (this.isHolding) this.streams.watch(payload);
    // When a stream breaks, the framework closes the connection, and afterwards that looks like a caller who has left.
    else if (isStream(payload)) this.watch();
  }

  /** This stream goes into the answer now. */
  protected watchPiped(stream: Readable): void {
    this.streams.watchPiped(stream);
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

  override endHandler({ hasThrown } = { hasThrown: false }): void {
    this.#handlerOutlastedCaller ||= this.callerLeft;
    // One that throws behind its own answer may have learned only then that an attempt failed, so its error counts.
    if (this.#isHandlerThrough || (hasThrown && this.isAnswered)) return;
    this.#isHandlerThrough = true;
    // It may have changed the status while its stream was on the way.
    if (this.#unseenStatus !== undefined) this.#unseenStatus = this.status;
  }

  loseHandler(): void {
    this.#isHandlerLost = true;
    this.tell();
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

  override keepSentStatus(): void {
    const response = this.#response;
    response.writeHead = wrapMethod(response.writeHead, (writeHead) => (...all) => {
      const given = Reflect.apply(writeHead, response, all);
      // A hook of the app may hold the head back, and over HTTP/2, a second one changes nothing once the first is out.
      if (response.headersSent && !this.callerLeft) this.#sentStatus ??= response.statusCode;
      return given;
    });
  }

  override judge(ask: () => boolean): boolean {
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

  override closeRefusedUpgrade(): void {
    if (this.isUpgrade) this.#response.once("finish", () => this.#socket.destroySoon());
  }

  /** While the handler is silent, the bytes of others on the connection don't count. */
  override watchTraffic(): () => boolean {
    const traffic = new Traffic(this.#socket);
    return () => {
      const bodyArrives = this.readsBody && !this.#request.complete;
      const isOnItsWay = bodyArrives || this.#response.headersSent || this.isTakenOver;
      return traffic.hasMoved() && isOnItsWay && !this.isOver;
    };
  }

  override watchAnswers(): () => boolean {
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

  /** The app ends the answer now, with the last piece of it or without one. */
  protected beforeEnd(_piece: unknown): void {}

  /** The connection has closed, perhaps for the second time. */
  protected afterClose(): void {}

  protected override listen(): void {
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
    if ("stream" in this.#request)
      keepStatusForNobody(this.#response, () => {
        const isFirst = !this.isWorkedOut;
        this.#isWorkedOut = true;
        return isFirst;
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
      this.beforeEnd(all[0]);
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
