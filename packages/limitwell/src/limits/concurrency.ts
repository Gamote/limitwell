import { type ConcurrencyLimit, createLimit, LimitKind } from "./limit.js";
import type { LimitOptions, OptionsBeside } from "./options.js";
import { checkSettings } from "./settings.js";
import type { NamesCaller, Size, WhoFor } from "./size.js";

/**
 * So much open at the same moment, counted until the work has ended: `concurrency(20)`. Work that may run
 * longer than 15 minutes needs a larger `longestWork`, or it counts as forgotten.
 */
export function concurrency<
  const S extends Size,
  const Unit extends string = never,
  const From extends string = never,
>(
  size: S & NamesCaller<S>,
  ...options: OptionsBeside<S, LimitOptions<S, Unit, From>>
): ConcurrencyLimit<WhoFor<S>, NoInfer<Unit>, NoInfer<From>> {
  return createLimit(checkSettings(LimitKind.CONCURRENCY, size, undefined, options[0]));
}
