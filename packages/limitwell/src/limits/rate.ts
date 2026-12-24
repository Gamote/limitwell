import type { Duration } from "./duration.js";
import { createLimit, LimitKind, type RateLimit } from "./limit.js";
import type { OptionsBeside, RateOptions } from "./options.js";
import { checkSettings } from "./settings.js";
import type { NamesCaller, Size, WhoFor } from "./size.js";

/**
 * So much in a period: `rate(100, { minutes: 1 })` never lets more than 100 through in any minute, wherever
 * it begins. Whoever uses up all 100 at once gets the next one a minute later. With
 * `{ burst: Burst.WHOLE_LIMIT }` it is a steady pace instead, and the next one comes after 0.6 seconds.
 *
 * From 128 on, a request counts up to a 120th of the period longer: half a second for a minute, 12 minutes for
 * a day. 0 lets nobody through. A number that makes no sense throws a `LimitError` here, when the program starts.
 */
export function rate<
  const S extends Size,
  const Unit extends string = never,
  const From extends string = never,
>(
  size: S & NamesCaller<S>,
  period: Duration,
  ...options: OptionsBeside<S, RateOptions<S, Unit, From>>
): RateLimit<WhoFor<S>, NoInfer<Unit>, NoInfer<From>> {
  return createLimit(checkSettings(LimitKind.RATE, size, period, options[0]));
}
