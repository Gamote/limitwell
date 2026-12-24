import type { Every } from "./choices.js";
import { createLimit, LimitKind, type QuotaLimit } from "./limit.js";
import type { OptionsBeside, QuotaOptions } from "./options.js";
import { checkSettings } from "./settings.js";
import type { NamesCaller, Size, WhoFor, WhoForBoth } from "./size.js";

/**
 * So much in a day, a week, a month or a year of the calendar: `quota(10_000, Every.MONTH)`. All of it is there again
 * on the 1st at midnight, in UTC unless you write a `timeZone`, or on another day with `begins`. For a number of days from
 * now on, use `rate`.
 *
 * A caller whose plan changes goes on with the same count. While work runs it holds its estimate, and others can be
 * refused for that until the next period: let only a few run at once, with `concurrency` beside it.
 *
 * It protects, and is no invoice: a store that loses its data loses the count with it.
 */
export function quota<
  const S extends Size,
  const Unit extends string = never,
  const E extends Every = Every,
  Who = WhoFor<S>,
>(
  size: S & NamesCaller<S>,
  every: E,
  ...options: OptionsBeside<S, QuotaOptions<S, Unit, Who, E>>
): QuotaLimit<WhoForBoth<S, NoInfer<Who>>, NoInfer<Unit>> {
  return createLimit(checkSettings(LimitKind.QUOTA, size, every, options[0]));
}
