import { callerInLine, sharesLine } from "../claims/caller-in-line.js";
import type { Claim, ClaimPart } from "../claims/claim.js";

/**
 * How many requests of each caller wait, for lines that several share and that take only so many of one caller. A request
 * counts from its first wait until it has its answer, in whichever line it stands. So nobody gets past the number by
 * waiting at another limit first, and nobody is refused for it after a wait.
 */
export class WaitingCallers {
  readonly #counts = new Map<string, number>();
  /** Where each request counts that waits. */
  readonly #keys = new Map<Claim, readonly string[]>();

  /** Of so many requests and callers it knows something. */
  get size(): number {
    return this.#keys.size + this.#counts.size;
  }

  /** The limit where as many of this caller wait as may. */
  partFull(claim: Claim): ClaimPart | undefined {
    return claim.parts.find((part) => {
      const key = keyAt(part, claim);
      const most = part.settings.wait?.perCaller;
      return key !== undefined && most !== undefined && (this.#counts.get(key) ?? 0) >= most;
    });
  }

  add(claim: Claim): void {
    const keys = claim.parts.map((part) => keyAt(part, claim)).filter((key) => key !== undefined);
    if (keys.length === 0) return;
    this.#keys.set(claim, keys);
    for (const key of keys) this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
  }

  remove(claim: Claim): void {
    for (const key of this.#keys.get(claim) ?? []) {
      const others = (this.#counts.get(key) ?? 0) - 1;
      if (others > 0) this.#counts.set(key, others);
      else this.#counts.delete(key);
    }
    this.#keys.delete(claim);
  }
}

/** Absent where the limit takes any number of one caller, where this one is in already, and when the call names nobody. */
function keyAt(part: ClaimPart, claim: Claim): string | undefined {
  const { settings, limit, wasIn = false } = part;
  if (settings.wait?.perCaller === undefined || wasIn || !sharesLine(part)) return undefined;
  const caller = callerInLine(part, claim);
  return caller === undefined ? undefined : `${limit.key} ${caller}`;
}
