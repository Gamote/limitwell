import type { Duration } from "./duration.js";
import { createLimit, type FailureLimit, LimitKind } from "./limit.js";
import type { FailureOptions, OptionsBeside } from "./options.js";
import { checkSettings } from "./settings.js";
import type { NamesCaller, Size, WhoFor } from "./size.js";

/**
 * So many failures in a period: `failures(5, { minutes: 15 })`. What a failure is, you say where the work is.
 *
 * While work runs it is held as a possible failure, so 200 sign-ins at once get no more tries than 5. A sixth
 * person who signs in while five others are being checked waits for them, up to 2 seconds; `waitUpTo` changes
 * that time, and `OverLimit.REFUSE` refuses at once. Whoever is over the limit by real failures is always
 * refused at once.
 *
 * Never more than 5 fail in any 15 minutes: whoever has failed 5 times in a row is locked out for 15 minutes.
 * With `{ burst: Burst.WHOLE_LIMIT }` the next try comes after 3 minutes, and at most 9 fail in 15 minutes.
 */
export function failures<const S extends Size, const From extends string = never>(
  size: S & NamesCaller<S>,
  period: Duration,
  ...options: OptionsBeside<S, FailureOptions<S, From>>
): FailureLimit<WhoFor<S>, NoInfer<From>> {
  return createLimit(checkSettings(LimitKind.FAILURES, size, period, options[0]));
}
