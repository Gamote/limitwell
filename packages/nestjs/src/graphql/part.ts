import {
  allPassed,
  hasFailed,
  isAttempt,
  LimitedRequest,
  type OpenApp,
  PartExchange,
  type RouteLimit,
  type RouteLimits,
  UnsentResponse,
} from "@limitwell/http";
import { HttpStatus } from "@nestjs/common";
import { Check } from "../requests/check.js";
import { setHeader } from "../requests/on-nest.js";
import type { KnownRoute } from "../routes/known-routes.js";
import type { SentQuery } from "./sent-query.js";

/** For the functions of the app, which may call what Express and Fastify have. */
class PartResponse extends UnsentResponse {
  header(name: string, value: string | number): this {
    return this.setHeader(name, value);
  }

  status(status: number): this {
    this.statusCode = status;
    return this;
  }

  code(status: number): this {
    return this.status(status);
  }

  send(): this {
    return this.end();
  }

  json(): this {
    return this.end();
  }
}

/** What one field of GraphQL has to pass by itself, or all fields of an operation together. */
export class Part extends Check {
  readonly #response: PartResponse;

  constructor(
    { request, raw, answer }: SentQuery,
    { limiter }: KnownRoute,
    limits: RouteLimits,
    app: OpenApp,
    isCounted?: (limit: RouteLimit) => boolean,
  ) {
    const response = new PartResponse(
      raw,
      answer && ((name, value) => setHeader(answer.reply, name, value)),
    );
    super(
      new LimitedRequest({
        limiter: answer === undefined ? withoutHeaders(limiter) : limiter,
        request,
        reply: response,
        exchange: new PartExchange(raw, response, false),
        route: limits,
        app,
        isCounted,
      }),
    );
    this.#response = response;
  }

  override run(ended: Promise<unknown>): void {
    // Over a WebSocket this is over as soon as nothing of it runs, also when a field is then tried once more.
    if (!this.exchange.isOver || this.exchange.callerLeft) super.run(ended);
  }

  /** The answer is out, or nobody waits for it, and nothing of this part runs any more. `status` is one of {@link HttpStatus}. */
  finish(status: number): void {
    this.#response.finish(status);
  }

  /** For what several fields pass together, each with its own end. If `failed` calls one of them a failure, that counts. */
  finishAs(statuses: readonly number[]): void {
    const { limiter, request, route } = this.limited;
    const isFailure = (status: number) =>
      hasFailed(limiter, request, this.#response.status(status));
    const decides = statuses.length > 1 && route.all.some(isAttempt);
    this.finish((decides ? statuses.find(isFailure) : statuses[0]) ?? HttpStatus.OK);
  }

  /** For `held`. The request of a WebSocket lives on, so nothing is kept there. */
  keepAt(place: object): void {
    const before = allPassed.get(place);
    allPassed.set(place, { limited: this.limited, before });
  }
}

/** Nothing of a WebSocket has headers, and the request of its connection would keep what they say. */
function withoutHeaders(limiter: KnownRoute["limiter"]): KnownRoute["limiter"] {
  const options = { ...limiter.options, showsClosestRate: false, showsEveryLimit: false };
  return { ...limiter, options };
}
