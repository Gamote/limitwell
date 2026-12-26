import { NoticeCode } from "limitwell";
import { isSameCaller } from "../callers/same-caller.js";
import type { RouteLimit } from "../routes/route-limits.js";
import type { Limiter } from "./limiter.js";
import { type NamedCallers, nameCallers } from "./named-callers.js";

/**
 * Whoever has another name right before the handler than on arrival has signed in after the check, and was counted as
 * somebody else.
 */
export function reportKnownLater(
  { adapter, framework }: Limiter,
  request: object,
  asked: readonly RouteLimit[],
  before: NamedCallers["who"],
): void {
  // An address stays the same, and is gone once the caller has left. Whoever left before the check was never counted.
  const mayHaveChanged = asked.filter(
    ({ name, nameCaller }) => nameCaller !== framework.ip && Object.hasOwn(before, name),
  );
  const { who, faults = {} } = nameCallers(mayHaveChanged, request);
  for (const { name: limit } of mayHaveChanged)
    if (!Object.hasOwn(faults, limit) && !isSameCaller(before[limit], who[limit]))
      adapter.notice({
        code: NoticeCode.CALLER_KNOWN_LATER,
        limit,
        route: framework.routeName(request),
        message:
          "it counted one caller on arrival, and right before the handler its function names another. The sign-in runs after the check. Register the plugin after the sign-in, or write beforeHandler((request) => ...)",
      });
}
