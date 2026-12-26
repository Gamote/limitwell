import { LimitError, LimitKind, type Refused } from "limitwell";
import type { Adapter, Policy } from "limitwell/adapter";
import { wholeSeconds } from "./whole-seconds.js";

/** The headers of draft-ietf-httpapi-ratelimit-headers-12: what is allowed, and what is left of it. */
export const DRAFT_12_HEADERS = { ALLOWED: "ratelimit-policy", LEFT: "ratelimit" } as const;

/** The longest whole number that a header may hold (RFC 9651). */
const LARGEST = 999_999_999_999_999;

/** The same with every answer, so that a client can plan. A month and a year have no length that always holds. */
export function describeAllowed(policies: readonly Policy[]): string {
  return policies
    .map(({ name, most, windowMs, isSteady }) => {
      const hasWindow = isSteady && windowMs % 1000 === 0;
      return `"${name}";q=${atMost(most)}${hasWindow ? `;w=${windowMs / 1000}` : ""}`;
    })
    .join(", ");
}

/** Beside a refusal the time is the one of `Retry-After`, which is never earlier. */
export function describeLeft(policies: readonly Policy[], refused?: Refused): string {
  return policies
    .filter(({ left }) => left !== undefined)
    .map((policy) => {
      const ms = refused === undefined ? usableForMs(policy) : refused.retryAfterMs;
      const window = ms === undefined ? "" : `;w=${Math.max(1, wholeSeconds(ms))}`;
      return `"${policy.name}";a=${atMost(policy.left ?? 0)}${window}`;
    })
    .join(", ");
}

/** All limiters that answer the same request share these headers, which name each limit. */
export function refuseSameNames(limiters: readonly Adapter[]): void {
  const names = new Map<string, { readonly name: string; readonly of: Adapter }>();
  for (const adapter of limiters)
    for (const [name, kind] of adapter.kinds) {
      const isPlain = kind === LimitKind.RATE || kind === LimitKind.QUOTA;
      if (!isPlain || adapter.unit(name) !== undefined) continue;
      const twin = names.get(name.toLowerCase());
      if (twin !== undefined)
        throw new LimitError(
          `The limits "${twin.name}" and "${name}" are one and the same in the header RateLimit, which doesn't tell large letters from small ones. Rename one of them${twin.of === adapter ? "" : ", or switch these headers off at one of the two limiters"}`,
        );
      names.set(name.toLowerCase(), { name, of: adapter });
    }
}

/**
 * Never more in less time than the limit itself allows, or a client would send all of it at once: at the end of a month
 * a large rest isn't for the last second.
 */
function usableForMs({ most, windowMs, left = 0, fullAgainMs = 0 }: Policy): number {
  return Math.max(fullAgainMs, (windowMs * left) / most);
}

function atMost(amount: number): number {
  return Math.min(Math.floor(amount), LARGEST);
}
