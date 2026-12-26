import { NoticeCode, skip } from "limitwell";
import { readAtOnce } from "../routes/read-at-once.js";
import type { RefusedAttempts } from "../routes/refused-attempts.js";
import { isAttempt, type RouteLimit } from "../routes/route-limits.js";
import type { Limiter } from "./limiter.js";

/** An attempt has failed, and these limits were never asked about it. If one of them counts failures, it can't protect here. */
export function reportUnlimitedFailure(
  { adapter, framework }: Limiter,
  request: object,
  notAsked: readonly RouteLimit[],
): void {
  const limit = notAsked.filter(isAttempt).find((one) => !isSkipped(one, request));
  if (limit === undefined) return;
  const whatToDo = limit.isLate
    ? "Name a caller that is known on arrival, or check the password in the handler"
    : "Register the plugin before the hook that checks the password. A limit that needs its user is then marked with beforeHandler";
  adapter.notice({
    code: NoticeCode.FAILURE_NOT_LIMITED,
    limit: limit.name,
    route: framework.routeName(request),
    message: `a hook refused this attempt before the limit was asked, so guesses are not limited here. ${whatToDo}`,
  });
}

/** What HTTP has for somebody who may not come in. Other refusals are more often about broken input. */
const FOR_WRONG_PASSWORD = [401, 403];

/** `failed` seems to look for another answer than the one that the route gives to a wrong password. */
export function reportMissedFailures(
  { adapter, framework }: Limiter,
  request: object,
  { limit, count, statuses }: RefusedAttempts,
): void {
  const status = FOR_WRONG_PASSWORD.find((one) => statuses.includes(one)) ?? statuses[0];
  // Made here, since it takes some milliseconds, and hardly any app ever needs it.
  const all = new Intl.ListFormat("en-GB").format(statuses.map(String));
  adapter.notice({
    code: NoticeCode.FAILURE_NOT_SEEN,
    limit,
    route: framework.routeName(request),
    message: `this route has refused ${count} attempts with ${all}, and \`failed\` called none of them a failure. If one of these is your answer to a wrong password, guesses are not limited here. Let \`failed\` answer true for it, such as \`(request, reply) => reply.statusCode === ${status}\``,
  });
}

function isSkipped({ nameCaller }: RouteLimit, request: object): boolean {
  try {
    return readAtOnce(nameCaller(request)) === skip;
  } catch {
    return false;
  }
}
