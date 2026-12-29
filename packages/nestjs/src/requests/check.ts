import type { LimitedRequest, NodeExchange } from "@limitwell/http";
import type { CanActivate } from "@nestjs/common";
import { type MayRun, makeCallerLeftException, throwUnless } from "./on-nest.js";

/**
 * A request at its limits, or a part of one. They are asked once: whoever asks again gets the same answer, such as an
 * interceptor of the app that tries a method once more. The answer is for a {@link CanActivate}.
 */
export class Check {
  readonly limited: LimitedRequest<NodeExchange>;
  #arrival: MayRun | undefined;
  #beginning: MayRun | undefined;

  constructor(limited: LimitedRequest<NodeExchange>) {
    this.limited = limited;
  }

  get exchange(): NodeExchange {
    return this.limited.exchange;
  }

  arrive(): MayRun {
    this.#arrival ??= attempt(() => throwUnless(this.limited.arrive(), this.limited));
    return this.#arrival;
  }

  /** Behind all guards and interceptors, for what is known only then. */
  begin(): MayRun {
    this.#beginning ??= attempt(() => throwUnless(this.limited.beginHandler(), this.limited));
    return this.#beginning;
  }

  /** The method runs now, until `ended`. Throws when nobody waits for its answer any more. */
  run(ended: Promise<unknown>): void {
    let runs = false;
    this.limited.handle(() => {
      runs = true;
      return ended;
    });
    if (!runs) throw makeCallerLeftException();
  }
}

function attempt(ask: () => MayRun): MayRun {
  try {
    return ask();
  } catch (error) {
    return Promise.reject(error);
  }
}
