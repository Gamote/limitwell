import type { LimitedRequest, NodeExchange } from "@limitwell/http";
import type { ExecutionContext } from "@nestjs/common";
import type { KnownRoute } from "../routes/known-routes.js";
import { Check } from "./check.js";
import type { MayRun } from "./on-nest.js";

/** One call of a method that has limits. */
export interface LimitedCall {
  /** Behind all guards. */
  passGuards(): MayRun;
  /** Behind all interceptors as well. */
  begin(): MayRun;
  /** The method runs now, until `ended`. Throws when nobody waits for its answer any more. */
  run(ended: Promise<unknown>): void;
  /** The method has ended and gave nothing. Calls `end` when nothing of it can go on any more. */
  giveNothing(end: () => void): void;
  /** Nobody waits for the method any more, and nobody will see it end. */
  lose(): void;
  readonly route: KnownRoute;
  readonly exchange: NodeExchange;
}

/** What stays the same for a call from the first guard to the method. Absent where no request comes in. */
export function findKey(context: ExecutionContext): object | undefined {
  const type = context.getType<string>();
  if (type === "http") return context.getArgByIndex(0);
  return type === "graphql" ? context.getArgByIndex(3) : undefined;
}

/** For a web request. */
export class RouteCall extends Check implements LimitedCall {
  readonly route: KnownRoute;

  constructor(route: KnownRoute, limited: LimitedRequest<NodeExchange>) {
    super(limited);
    this.route = route;
  }

  passGuards(): MayRun {
    return this.route.needsEnd || this.begin();
  }

  /** NestJS answers for it now, or the method has begun something that answers later. */
  giveNothing(end: () => void): void {
    const { exchange } = this;
    let isLost = false;
    const look = () => {
      if (exchange.isAnswered) end();
      else if (exchange.callerLeft && !isLost) {
        isLost = true;
        this.lose();
      }
    };
    exchange.onChange(look);
    setImmediate(look);
  }

  lose(): void {
    this.exchange.loseHandler();
  }
}
