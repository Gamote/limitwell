import { describe } from "../reports/describe.js";
import type { Duration } from "./duration.js";
import { createLimit, LimitKind, type RateLimit } from "./limit.js";
import { LimitError } from "./limit-error.js";
import type { RateOptions } from "./options.js";
import { checkSettings } from "./settings.js";
import type { WhoFor } from "./size.js";

const RATE_TEXT = /^\s*(\d+)\s*\/\s*(?:(\d+)\s*)?(second|minute|hour|day)s?\s*$/;

/**
 * A rate from text that comes from outside, such as a setting: `"100/minute"`, `"5/15 minutes"`.
 * Throws a `LimitError` that says what is wrong with the text.
 */
export function parseRate<const Unit extends string = never, const From extends string = never>(
  text: string,
  options?: RateOptions<number, Unit, From>,
): RateLimit<WhoFor<number>, NoInfer<Unit>, NoInfer<From>> {
  const [, limit, count = "1", unit] = RATE_TEXT.exec(String(text)) ?? [];
  if (unit === undefined)
    throw new LimitError(
      `${describe(text)} is not a rate. Write for example "100/minute" or "5/15 minutes"`,
    );
  const per = { [`${unit}s`]: Number(count) } as Duration;
  return createLimit(checkSettings(LimitKind.RATE, Number(limit), per, options));
}
