import type { Readable } from "node:stream";
import { type Allowed, addressKey, type Held, Reason, type Refused } from "limitwell";
import type { ForHeaders } from "limitwell/adapter";
import { isSameCaller } from "../callers/same-caller.js";
import {
  isAddress,
  mayBeAddress,
  NO_ADDRESS,
  reportUnreadable,
  watchAddress,
} from "../callers/watch-address.js";
import type { Questions, RouteLimit, RouteLimits } from "../routes/route-limits.js";
import type { Exchange } from "../web/exchange.js";
import { type AskAnswer, readCost } from "./asker.js";
import { makeCallerLeftError } from "./caller-left-error.js";
import { HandlerRun } from "./handler-run.js";
import { reportKnownLater } from "./known-later.js";
import type { Limiter } from "./limiter.js";
import { type NamedCallers, nameCallers, type Origin } from "./named-callers.js";
import { type OpenApp, sayClosing } from "./open-app.js";
import { NOTHING_YET, OpenWork } from "./open-work.js";
import { refuse } from "./refuse.js";
import { allShown, ShownLimits } from "./shown-limits.js";
import type { Surroundings } from "./surroundings.js";
import { WorkEnd } from "./work-end.js";

/** May the framework go on with the request? When not, the request has its answer, or nobody waits for one. */
export type MayGoOn = boolean | Promise<boolean>;

type Answer = Allowed<string> | Refused;

interface About<Followed> extends Omit<Surroundings, "counted" | "address" | "exchange"> {
  readonly exchange: Followed;
}

const NOBODY_WAITS = "Nobody waits for the answer any more, so the handler didn't run";
const BODY_IS_LOST = "The caller left before all of its body was read, so the handler didn't run";

/**
 * One request on its way past the limits of one limiter. Where it holds nothing, the core only answers. Everything else
 * is open work until its end.
 *
 * A framework calls these in this order, and goes on only after `true`:
 *
 * - `arrive` before the work that the limits are for, or it is done for a request that is refused.
 * - `beginBody` and `readBody` around the hooks that may look at the body on its way, and `endBody` when it is there.
 *   Without them, whoever sends a body slowly keeps its place at a limit on failures.
 * - `beginHandler` after every hook, for limits that need the body, or a user whom a hook finds.
 * - `handle` around the handler, or its place goes when the answer is out although it still works.
 *
 * Where an app puts its limits between its own functions, as middleware, only the first and the last are called. What the
 * last one runs then gives nothing back, and the request is over with its answer.
 */
export class LimitedRequest<Followed extends Exchange = Exchange> implements Surroundings, Origin {
  readonly limiter: Limiter;
  readonly request: object;
  readonly reply: object;
  readonly exchange: Followed;
  readonly route: RouteLimits;
  readonly app: OpenApp;
  readonly isCounted: Surroundings["isCounted"];
  counted: NamedCallers["who"] | undefined;
  arrivedAs: NamedCallers["who"] | undefined;
  readonly #questions: Questions;
  /** Absent as long as nothing is held. */
  #end: WorkEnd | undefined;
  #work: OpenWork | undefined;
  /** What has let it in without work that is open. It becomes that when the app asks what the request holds. */
  #letIn: readonly AskAnswer[] = NOTHING_YET;
  #isBeforeHandler = false;
  /** As the framework has it. Absent where it isn't read on arrival. */
  #plainAddress: string | undefined;
  #address: string | undefined;
  #handler: HandlerRun | undefined;

  constructor(about: About<Followed>) {
    const { limiter, request, reply, exchange, route, app, isCounted } = about;
    this.limiter = limiter;
    this.request = request;
    this.reply = reply;
    this.exchange = exchange;
    this.route = route;
    this.app = app;
    this.isCounted = isCounted;
    this.#questions = route.when(exchange.readsBody);
    // What a route says of itself holds for every limit, also for one that stands in front of all routes.
    exchange.isForAttempts ||= route.isForAttempts;
    exchange.runsWhenCallerLeft ||= route.runWhenCallerLeft;
    if (route.needsHold) this.#openWork();
  }

  /** Read only once: a request may have none any more when its caller has left, or its body was sent on. */
  get address(): string {
    this.#address ??= addressKey(
      this.#plainAddress ?? this.limiter.framework.readAddress(this.request),
    );
    return this.#address;
  }

  /** The key of the address is made only for somebody who needs it. */
  get arrivedFrom(): string | undefined {
    return this.#plainAddress === undefined ? undefined : this.address;
  }

  arrive(): MayGoOn {
    const { onArrival, mayLoseAddress } = this.#questions;
    if (mayLoseAddress.length > 0) this.#nameOnArrival(mayLoseAddress);
    return this.#ask(onArrival);
  }

  /** Before every hook that may look at the body on its way. */
  beginBody(body: Readable): MayGoOn {
    if (!this.#isWanted()) return this.#stop();
    if (this.exchange.hasLostBody(body)) return this.#stop(BODY_IS_LOST);
    this.#work?.beginBody((limits) => this.#takeAgain(limits));
    return true;
  }

  /** After these hooks. One of them may have read the body, and hands on another one. */
  readBody(body: Readable): MayGoOn {
    if (!this.#isWanted()) return this.#stop();
    if (this.exchange.hasLostBody(body)) return this.#stop(BODY_IS_LOST);
    if (this.#end !== undefined) this.#end.isReadingBody = this.exchange.readsBody;
    return true;
  }

  /** The body is there, or there is none. */
  endBody(): MayGoOn {
    if (this.#end !== undefined) this.#end.isReadingBody = false;
    if (!this.#isWanted()) return this.#stop();
    if (this.exchange.hasLostBody()) return this.#stop(BODY_IS_LOST);
    return this.#orStop(this.#work?.takePlaces() ?? true);
  }

  /** After every hook. Some frameworks run these once more for a handler that sends its request on. */
  beginHandler(): MayGoOn {
    if (this.#isBeforeHandler) return true;
    this.#isBeforeHandler = true;
    this.#nameAgain();
    return this.#ask(this.#questions.beforeHandler);
  }

  handle(handler: () => unknown): unknown {
    if (!this.#isWanted()) {
      this.#stop();
      return undefined;
    }
    this.#handler = new HandlerRun(this.limiter.framework.sendsWhatHandlersGive);
    this.#end?.watchHandler(this.#handler);
    return this.#handler.run(handler);
  }

  /**
   * For a middleware that sees what its route has answered. Attempts are judged by that, and not by what stands above it
   * makes of the answer.
   */
  judge(): void {
    this.#work?.judge();
  }

  describeHeld(): Held | undefined {
    return (this.#letIn.length > 0 ? this.#openWork() : this.#work)?.describe();
  }

  #openWork(): OpenWork {
    if (this.#work !== undefined) return this.#work;
    const end = new WorkEnd(this, () => work.finish());
    const work = new OpenWork(this, end);
    this.#end = end;
    this.#work = work;
    for (const letIn of this.#letIn) work.follow(letIn);
    // Only now, when all of the work is known, since a handler that has ended says so at once.
    if (this.#handler !== undefined) end.watchHandler(this.#handler);
    const look = () => {
      work.tellSignals();
      end.look();
    };
    this.exchange.onChange(look);
    // Perhaps nothing changes any more after this.
    look();
    return work;
  }

  /** A function that needs what a hook finds out names nobody yet, and is asked again before the handler. */
  #nameOnArrival(limits: readonly RouteLimit[]): void {
    this.arrivedAs = nameCallers(limits, this.request).who;
    if (Object.values(this.arrivedAs).some(mayBeAddress))
      this.#plainAddress = this.limiter.framework.readAddress(this.request);
  }

  #nameAgain(): void {
    const { signInFirst } = this.limiter.framework.advice;
    if (this.counted === undefined || signInFirst === undefined) return;
    if (this.route.isNamedAgain())
      reportKnownLater(
        this.limiter,
        this.request,
        this.#questions.onArrival,
        this.counted,
        signInFirst,
      );
  }

  /** This may run outside of every hook, where nobody else answers an error. */
  async #takeAgain(limits: readonly RouteLimit[]): Promise<boolean> {
    try {
      const mayGoOn = this.#isWanted() && (await this.#askCore(limits));
      // Over HTTP/1.1, whoever reads the body is told that the connection has closed, and ends the request.
      if (!mayGoOn && !this.exchange.isRequestGone) this.#stop();
      return mayGoOn;
    } catch (error) {
      this.limiter.framework.fail(this.reply, error);
      return false;
    }
  }

  #ask(limits: readonly RouteLimit[]): MayGoOn {
    // The error handler of the app has it now, and may call for the hooks of an address that leads nowhere.
    if (this.exchange.isAbandoned) return true;
    if (!this.#isWanted()) return this.#stop();
    return this.#orStop(limits.length === 0 || this.#askCore(limits));
  }

  #orStop(mayGoOn: MayGoOn): MayGoOn {
    return typeof mayGoOn === "boolean" ? mayGoOn : mayGoOn.then((may) => may || this.#stop());
  }

  #askCore(limits: readonly RouteLimit[]): MayGoOn {
    const named = nameCallers(limits, this.request, this.counted, this);
    if (this.route.isAddressWatched()) this.#watchAddress(named.who);
    this.counted = this.counted === undefined ? named.who : { ...this.counted, ...named.who };
    const isNew = (limit: RouteLimit) => !this.isCounted?.(limit, named.who[limit.name]);
    const left = this.isCounted === undefined ? limits : limits.filter(isNew);
    if (left.length === 0) return true;
    const asked = left.length === limits.length ? named : pick(named, left);
    return this.route.needsHold ? this.#askAndHold(left, asked) : this.#askOnly(left, asked);
  }

  isDetached(): boolean {
    return this.limiter.framework.readAddressSource(this.request).whyDetached !== undefined;
  }

  /** Whoever is named by nobody counts by address too. */
  #watchAddress(who: NamedCallers["who"]): void {
    // Node keeps the address at a connection once it is read, and all requests get slower when only some have one.
    const named = Object.values(who).filter(mayBeAddress);
    if (named.length === 0) return;
    const { address, limiter, request } = this;
    const { adapter, framework } = limiter;
    // Many apps pass on the address as it is.
    const plain = framework.readAddress(request);
    const isByAddress = (one: unknown) =>
      isSameCaller(one, address) ||
      isSameCaller(one, undefined) ||
      isSameCaller(one, plain) ||
      isAddress(one, plain);
    if (named.some(isByAddress))
      watchAddress(adapter, address, framework.readAddressSource(request));
    else if (named.some((one) => isSameCaller(one, NO_ADDRESS))) reportUnreadable(adapter);
  }

  #askOnly(limits: readonly RouteLimit[], named: NamedCallers): MayGoOn {
    const { app, limiter, request, route } = this;
    const asked = limiter.adapter.ask(named.who, () => {
      const { cost, costFault } = readCost(route, limits, request, limiter.framework.advice);
      const wasClosing = app.isClosing();
      return {
        cost,
        costFault,
        nameless: () => this.address,
        route: () => limiter.framework.routeName(request),
        faults: named.faults,
        marked: route.named,
        hasLeft: () => !this.#isWanted() || (!wasClosing && app.isClosing()),
      };
    });
    if (!(asked instanceof Promise)) return this.#passAsked(asked, asked.answer);
    return asked.then((later) => {
      const { answer } = later;
      // Somebody still waits, so it can only be the app that has ended the wait.
      return this.#passAsked(later, answer.ok || !this.#isWanted() ? answer : sayClosing(answer));
    });
  }

  #passAsked(asked: AskAnswer, answer: Answer): MayGoOn {
    this.#show(answer, asked);
    if (!answer.ok) return this.#refuse(answer);
    this.#letIn = [...this.#letIn, asked];
    this.#work?.follow(asked);
    return true;
  }

  async #askAndHold(limits: readonly RouteLimit[], named: NamedCallers): Promise<boolean> {
    const answer = await this.#openWork().ask(limits, named);
    this.#show(answer, answer);
    if (!answer.ok) return this.#refuse(answer);
    this.#openWork().add(answer, limits);
    return true;
  }

  #show(answer: Answer, about: ForHeaders): void {
    const { showsClosestRate, showsEveryLimit } = this.limiter.options;
    if (showsClosestRate) this.#openShown().showClosestRate(answer, about.closestRate);
    if (showsEveryLimit) this.#openShown().showEveryLimit(answer, about.policies());
  }

  #openShown(): ShownLimits {
    const { limiter, request, reply } = this;
    const known = allShown.get(request);
    if (known !== undefined) return known;
    const shown = new ShownLimits(limiter.framework, reply);
    allShown.set(request, shown);
    return shown;
  }

  async #refuse(answer: Refused): Promise<boolean> {
    if (answer.reason === Reason.CALLER_LEFT) return false;
    this.exchange.wasRefused = true;
    await refuse(this, answer);
    return false;
  }

  /** Nothing more of a request runs when its caller has left, or when the app has closed the connection itself. */
  #isWanted(): boolean {
    const { exchange } = this;
    // Each of the first two looks at the connection, so the second is read only when it is needed.
    return !exchange.isOver || (exchange.callerLeft && exchange.runsWhenCallerLeft);
  }

  /**
   * The request goes no further. When its caller has left and nobody answers it, the framework still has to end it, since a
   * hook behind the answer may give back what an earlier one took, such as a database client. It ends with an error, so
   * that nobody saves half of the work.
   */
  #stop(why = NOBODY_WAITS): false {
    const { exchange, limiter, reply } = this;
    const { isAbandoned, isAnswered, isStillToBeAnswered, isTakenOver, wasRefused } = exchange;
    if (isAbandoned || isAnswered || isStillToBeAnswered || isTakenOver || wasRefused) return false;
    exchange.abandon();
    limiter.framework.fail(reply, makeCallerLeftError(why));
    return false;
  }
}

function pick({ who, faults }: NamedCallers, limits: readonly RouteLimit[]): NamedCallers {
  return { who: Object.fromEntries(limits.map(({ name }) => [name, who[name]])), faults };
}
