import type { Exchange } from "../node/exchange.js";
import type { RouteLimit, RouteLimits } from "../routes/route-limits.js";
import type { Limiter } from "./limiter.js";
import type { NamedCallers } from "./named-callers.js";
import type { OpenApp } from "./open-app.js";

/** One request, and what it belongs to. */
export interface Surroundings {
  readonly limiter: Limiter;
  readonly request: object;
  readonly reply: object;
  readonly exchange: Exchange;
  readonly route: RouteLimits;
  readonly app: OpenApp;
  /** Whom the limits have counted so far. */
  readonly counted: NamedCallers["who"] | undefined;
  /**
   * Has the request counted for this caller already? Where an app puts the same limit in front of all routes and of one, it
   * counts once. Absent where the framework joins them before.
   */
  readonly isCounted?: ((limit: RouteLimit, caller: unknown) => boolean) | undefined;
  /** Counts where nobody was named. */
  readonly address: unknown;
}
