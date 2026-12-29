import type { FastifyInstance } from "fastify";
import { LimitError, NoticeCode } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import type { RouteMark } from "./marks.js";

const NEVER_REGISTERED_MS = 60_000;
const BESIDE_THE_LIMITER_MS = 10_000;

/** A function of ours, whose caller in the app is looked for. */
export type AppCalled = (...all: never[]) => unknown;

/** Finds the marks on routes that no limiter has met. Such a route isn't limited, although its code says so. */
export class UnseenMarks {
  readonly #adapter: Adapter;
  /** Each with the line of code that made it. */
  readonly #lines = new Map<RouteMark, string>();
  #timer: NodeJS.Timeout | undefined;

  constructor(adapter: Adapter) {
    this.#adapter = adapter;
  }

  watch(mark: RouteMark, madeBy: AppCalled): void {
    this.#lines.set(mark, findLineThatCalled(madeBy));
    this.#tellIn(NEVER_REGISTERED_MS);
  }

  /**
   * To be called where the limiter is registered. The marks of now that are unseen when the app is ready stand on routes
   * above the limiter, if it has any there. Later ones stand in a scope beside it, or belong to an app that starts later.
   */
  lookIn(app: FastifyInstance): void {
    const marks = this.#list();
    const mayBeAbove = marks.length > 0 && app.printRoutes().includes("/") ? marks : [];
    app.addHook("onReady", (done) => {
      this.#refuse(mayBeAbove);
      if (this.#list().length > 0) this.#tellIn(BESIDE_THE_LIMITER_MS);
      done();
    });
  }

  #list(): readonly RouteMark[] {
    for (const mark of this.#lines.keys()) if (mark.wasSeen) this.#lines.delete(mark);
    return [...this.#lines.keys()];
  }

  /** The app must not start when one of these is still unseen: its route stands above the limiter. */
  #refuse(marks: readonly RouteMark[]): void {
    const unseen = marks.find((mark) => !mark.wasSeen && this.#lines.has(mark));
    if (unseen === undefined) return;
    const line = this.#lines.get(unseen);
    this.#lines.delete(unseen);
    const what = unseen.isSkipped ? "`limiter.skip`" : "its limits";
    throw new LimitError(
      `The route marked at ${line} stands above the limiter or outside of its scope, so ${what} would do nothing. Write \`await app.register(limiter)\` above that route, in the same scope or outside. If the mark is for another app in this process, give that app a fastifyLimiter() of its own`,
    );
  }

  #tellIn(ms: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#tell(), ms).unref();
  }

  #tell(): void {
    for (const mark of this.#list()) {
      const [limit] = Object.keys(mark.callers);
      this.#adapter.notice({
        code: NoticeCode.NOT_USED,
        ...(limit === undefined ? {} : { limit }),
        route: `the route marked at ${this.#lines.get(mark)}`,
        message:
          "the mark does nothing, because the limiter didn't see this route. Write `await app.register(limiter)` before the route, in the same scope or outside",
      });
    }
    this.#lines.clear();
  }
}

/** Such as `/app/src/server.ts:12`. */
function findLineThatCalled(called: AppCalled): string {
  const trace: { stack?: string } = {};
  Error.captureStackTrace(trace, called);
  const caller = /^\s+at (?:.*\()?(?:file:\/\/)?(.+:\d+):\d+\)?$/m.exec(trace.stack ?? "");
  return caller?.[1] ?? "an unknown line";
}
