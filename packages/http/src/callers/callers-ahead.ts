import { skip } from "limitwell";
import type { Callers } from "./callers.js";

/** What the functions have said about one request. */
interface Named {
  readonly callers: Map<string, () => unknown>;
  answer?: unknown;
}

/**
 * Asks the functions that name the callers before the limits do, for a framework that finds a user only with `await`. The
 * limits themselves wait for nobody.
 */
export class CallersAhead {
  /** For the limits. They answer at once, about a request that was asked about before. */
  readonly callers: Callers;
  readonly #given: readonly (readonly [limit: string, nameCaller: Callers[string]])[];
  readonly #isAnswer: (error: unknown) => boolean;
  readonly #named = new WeakMap<object, Named>();

  /** `isAnswer` finds what the framework answers when it is thrown, such as a redirect to the sign-in. */
  constructor(callers: Callers, isAnswer: (error: unknown) => boolean) {
    this.#given = Object.entries(callers);
    this.#isAnswer = isAnswer;
    const names = this.#given.map(([limit]) => limit);
    this.callers = Object.fromEntries(
      names.map((limit) => [limit, (request) => this.#named.get(request)?.callers.get(limit)?.()]),
    );
  }

  /** Nobody has to wait when every function answers at once. An error is one for the limit whose caller it is. */
  ask(request: object): Promise<unknown> | undefined {
    const named: Named = { callers: new Map() };
    this.#named.set(request, named);
    const awaited: Promise<void>[] = [];
    for (const [limit, nameCaller] of this.#given) {
      const caller = callWithoutThrowing(nameCaller, request);
      if (isThenable(caller)) awaited.push(this.#wait(caller, limit, named));
      else named.callers.set(limit, () => caller);
    }
    return awaited.length === 0 ? undefined : Promise.all(awaited);
  }

  /** What one of the functions has thrown to answer the request. Its limit is skipped, and the others still count. */
  readAnswer(request: object): unknown {
    return this.#named.get(request)?.answer;
  }

  async #wait(given: PromiseLike<unknown>, limit: string, named: Named): Promise<void> {
    try {
      const caller = await given;
      named.callers.set(limit, () => caller);
    } catch (error) {
      const isAnswer = this.#isAnswer(error);
      if (isAnswer) named.answer ??= error;
      named.callers.set(limit, () => {
        if (isAnswer) return skip;
        throw error;
      });
    }
  }
}

function callWithoutThrowing(nameCaller: Callers[string], request: object): unknown {
  try {
    return nameCaller(request);
  } catch (error) {
    return Promise.reject(error);
  }
}

function isThenable(given: unknown): given is PromiseLike<unknown> {
  return typeof (given as Partial<PromiseLike<unknown>> | null | undefined)?.then === "function";
}
