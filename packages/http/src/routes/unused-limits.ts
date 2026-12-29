import { NoticeCode } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import type { Callers } from "../callers/callers.js";
import { inBackground } from "../web/in-background.js";

const TOLD_AFTER_MS = 600_000;

const unused = new WeakMap<Adapter, UnusedLimits>();

/** All apps with the same limits share one, since a limit may be there for only one of them. */
export function findUnusedLimits(adapter: Adapter): UnusedLimits {
  const found = unused.get(adapter) ?? new UnusedLimits(adapter);
  unused.set(adapter, found);
  return found;
}

/** Finds the limits that limit nothing: no route has them, and the app doesn't ask them by itself. */
export class UnusedLimits {
  readonly #adapter: Adapter;
  readonly #named = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #apps = 0;
  #wasTold = false;

  constructor(adapter: Adapter) {
    this.#adapter = adapter;
  }

  /** A route has these, or all routes together. */
  addNamed(callers: Callers): void {
    for (const limit of Object.keys(callers)) this.#named.add(limit);
  }

  /** Once an app is ready. Answers with a function for when it closes, since the timer keeps the limits in memory. */
  tellLater(): () => void {
    this.#apps += 1;
    this.#timer ??= inBackground(TOLD_AFTER_MS, () => this.#tell());
    return () => {
      this.#apps -= 1;
      if (this.#apps > 0) return;
      clearTimeout(this.#timer);
      this.#timer = undefined;
    };
  }

  #tell(): void {
    if (this.#wasTold) return;
    this.#wasTold = true;
    const adapter = this.#adapter;
    for (const limit of adapter.kinds.keys())
      if (!this.#named.has(limit) && !adapter.wasAsked(limit))
        adapter.notice({
          code: NoticeCode.NOT_USED,
          limit,
          message:
            "it limits nothing: ten minutes after the start no route has it, and nobody has asked it. Add it to a route, or remove it",
        });
  }
}
