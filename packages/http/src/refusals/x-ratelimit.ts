import type { RateState } from "limitwell/adapter";
import { wholeSeconds } from "./whole-seconds.js";

export const X_RATELIMIT_HEADERS = [
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
] as const;

/** What these headers say about one rate. The last one is in seconds. */
export function describeRate({
  size,
  left,
  fullAgainMs,
}: RateState): Record<(typeof X_RATELIMIT_HEADERS)[number], number> {
  return {
    "x-ratelimit-limit": size,
    "x-ratelimit-remaining": left,
    "x-ratelimit-reset": wholeSeconds(fullAgainMs),
  };
}
