import type { NodeExchange } from "@limitwell/http";
import { HttpException, HttpStatus } from "@nestjs/common";
import type { LimitedCall } from "../requests/limited-call.js";
import type { MayRun } from "../requests/on-nest.js";
import type { KnownRoute } from "../routes/known-routes.js";
import type { Operation, Operations } from "./operation.js";
import { Part } from "./part.js";
import type { SentQuery } from "./sent-query.js";

/** What a field has to pass in one operation. */
interface Passage {
  readonly operation: Operation;
  /** What it passes together with the other fields. */
  readonly shared: readonly Part[];
  readonly own: Part | undefined;
}

/** One field of a GraphQL operation, or one more use of it under another name. */
export class FieldCall implements LimitedCall {
  readonly route: KnownRoute;
  readonly #sent: SentQuery;
  readonly #operations: Operations;
  /** Over a WebSocket there may be two: that of its attempts, and from its method on that of all others. */
  readonly #passages: Passage[] = [];
  /** What it has to pass, in this order. */
  readonly #parts: Part[] = [];
  /** Absent until its method has ended. */
  #status: number | undefined;
  #hasPassedGuards = false;
  #hasBegun = false;
  #isLost = false;

  constructor(route: KnownRoute, sent: SentQuery, operations: Operations) {
    this.route = route;
    this.#sent = sent;
    this.#operations = operations;
  }

  /**
   * How it went, as the status that a web request would have. A guard behind the limits may refuse it, such as one that
   * checks a password, and nobody tells. An interceptor in front of the method may have the answer already.
   */
  get status(): number {
    return this.#status ?? (this.#hasPassedGuards ? HttpStatus.OK : HttpStatus.UNAUTHORIZED);
  }

  get wasRefused(): boolean {
    return this.#parts.some(({ exchange }) => exchange.wasRefused);
  }

  get isLost(): boolean {
    return this.#isLost;
  }

  get exchange(): NodeExchange {
    return (this.#parts.at(-1) as Part).exchange;
  }

  get #isOverSocket(): boolean {
    return this.#sent.answer === undefined;
  }

  arrive(): MayRun {
    this.#open(this.#isOverSocket ? this.route.overSocket.attempts : this.route, true);
    const mayRun = inTurn(this.#parts, (part) => part.arrive());
    if (this.#isOverSocket)
      for (const { operation } of this.#passages) operation.expect(this, mayRun);
    return mayRun;
  }

  passGuards(): MayRun {
    this.#hasPassedGuards = true;
    return true;
  }

  begin(): MayRun {
    if (this.#isOverSocket && !this.#hasBegun) this.#open(this.route.overSocket.others, false);
    this.#hasBegun = true;
    for (const { operation } of this.#passages) operation.enter(this);
    const mayRun = inTurn(this.#parts, (part) => part.begin());
    if (mayRun === true) return true;
    return mayRun.catch((error: unknown) => {
      // One limit has refused, so nothing was tried at any other either.
      if (this.wasRefused)
        for (const { own } of this.#passages) if (own !== undefined) own.exchange.wasRefused = true;
      this.#leave(error);
      throw error;
    });
  }

  run(ended: Promise<unknown>): void {
    try {
      for (const { operation, shared, own } of this.#passages) {
        operation.run(shared);
        own?.run(ended);
      }
    } catch (error) {
      this.#leave(error);
      throw error;
    }
    ended.then(
      () => this.#leaveAs(HttpStatus.OK),
      (error: unknown) => this.#leave(error),
    );
  }

  giveNothing(end: () => void): void {
    end();
  }

  lose(): void {
    this.#isLost = true;
    for (const { own } of this.#passages) own?.exchange.loseHandler();
    this.#leaveAs(HttpStatus.OK);
  }

  /**
   * Nothing of it comes any more: another field has its turn, or the operation is over. A limit of its own that counts
   * failures is there for a password, so an interceptor in front of the method has refused that, and has no answer ready.
   */
  finish(operation: Operation): void {
    const passage = this.#passages.find((one) => one.operation === operation);
    passage?.own?.finish(this.#status ?? HttpStatus.UNAUTHORIZED);
  }

  /** Nothing, where `route` has no limits. */
  #open(route: KnownRoute, isOnArrival: boolean): void {
    if (route.isFree) return;
    const { limits } = route;
    const { request, info, answer } = this.#sent;
    const operation = this.#operations.find(this.#sent, this.#isOverSocket && isOnArrival);
    const shared = operation.add(this, route);
    const own =
      limits.all.length === 0
        ? undefined
        : new Part(this.#sent, route, limits, this.#operations.app);
    const parts = own === undefined ? shared : [...shared, own];
    for (const part of parts) part.keepAt(info);
    if (answer !== undefined) own?.keepAt(request);
    this.#passages.push({ operation, shared, own });
    this.#parts.push(...parts);
  }

  #leave(error: unknown): void {
    this.#leaveAs(readStatus(error));
  }

  #leaveAs(status: number): void {
    this.#status = status;
    for (const { operation } of this.#passages) operation.leave();
  }
}

const STATUS_OF_CODE: Readonly<Record<string, number>> = {
  UNAUTHENTICATED: HttpStatus.UNAUTHORIZED,
  FORBIDDEN: HttpStatus.FORBIDDEN,
};

/** An error of GraphQL names its status as Apollo reads it, or has one of the codes that Apollo and NestJS write. */
function readStatus(error: unknown): number {
  if (error instanceof HttpException) return error.getStatus();
  const { http, code } = Object(Object(error).extensions);
  const status = Object(http).status ?? STATUS_OF_CODE[code];
  return typeof status === "number" ? status : HttpStatus.INTERNAL_SERVER_ERROR;
}

function inTurn(parts: readonly Part[], ask: (part: Part) => MayRun): MayRun {
  return parts.reduce<MayRun>(
    (before, part) => (before === true ? ask(part) : before.then(() => ask(part))),
    true,
  );
}
