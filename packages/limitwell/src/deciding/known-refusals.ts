import type { Checked, ClaimPart } from "../claims/claim.js";
import { hasPlaces } from "../limits/limit.js";
import { monotonicMs } from "../platform/clock.js";
import { NEVER } from "../stores/store.js";
import { RecentTimes } from "../work/recent-times.js";

/** At most so long, since another process may forget the count. */
const REMEMBERED_MS = 1000;
/** Then all are forgotten: they last a second at most, and only save a question. */
const REMEMBERED_AT_MOST = 10_000;

interface Full {
  readonly size: number;
  readonly microsecondsPerUnit: number;
  readonly roomAt: number;
  readonly fullAgainAt: number;
  readonly until: number;
}

/** A limit that is known to be full, without asking. */
export interface KnownRefusal {
  readonly part: ClaimPart;
  readonly waitMs: number;
  readonly fullAgainMs: number;
}

/**
 * Remembers for a moment that a caller is over a limit where one refusal says it for all. Otherwise somebody far over a
 * limit would cost the store as much as everybody who gets in.
 */
export class KnownRefusals {
  readonly #full = new Map<string, Full>();
  /** When something was given back last. */
  readonly #freed = new RecentTimes(REMEMBERED_MS);

  /** `askedAt` is the time of the question: its answer may not know what was given back since then. */
  remember(parts: readonly ClaimPart[], { limits }: Checked, askedAt: number): void {
    const now = monotonicMs();
    if (now - askedAt > REMEMBERED_MS) return;
    const waits = parts.map((part, at) => (part.limit.enforced ? (limits[at]?.waitMs ?? 0) : 0));
    const longest = Math.max(...waits.map((wait) => (wait === NEVER ? Infinity : wait)));
    for (const [at, part] of parts.entries()) {
      const wait = waits[at];
      // Only the longest: a shorter one would hide it, and send its caller back too early.
      if (typeof wait !== "number" || wait === 0 || wait !== longest || !saysItForAll(part))
        continue;
      const { key, size, microsecondsPerUnit } = part.limit;
      const freedAt = this.#freed.get(key);
      if (freedAt !== undefined && freedAt >= askedAt) continue;
      if (this.#full.size >= REMEMBERED_AT_MOST) this.#full.clear();
      this.#full.set(key, {
        size,
        microsecondsPerUnit,
        roomAt: now + wait,
        fullAgainAt: now + (limits[at]?.fullAgainMs ?? 0),
        until: now + Math.min(wait, REMEMBERED_MS),
      });
    }
  }

  /** Of the limits that are known to be full, the one with the longest time. */
  find(parts: readonly ClaimPart[]): KnownRefusal | undefined {
    if (this.#full.size === 0) return undefined;
    const now = monotonicMs();
    return parts
      .flatMap((part) => this.#findAt(part, now) ?? [])
      .reduce<KnownRefusal | undefined>(
        (longest, known) =>
          longest === undefined || known.waitMs > longest.waitMs ? known : longest,
        undefined,
      );
  }

  /** Something was given back there. */
  forget(key: string): void {
    this.#full.delete(key);
    this.#freed.set(key, monotonicMs());
  }

  #findAt(part: ClaimPart, now: number): KnownRefusal | undefined {
    const { key, size, microsecondsPerUnit, enforced } = part.limit;
    const full = this.#full.get(key);
    if (full === undefined || !enforced) return undefined;
    if (full.until <= now) {
      this.#full.delete(key);
      return undefined;
    }
    // A caller who has just got a larger plan isn't refused by the old one.
    if (full.size !== size || full.microsecondsPerUnit !== microsecondsPerUnit) return undefined;
    return {
      part,
      waitMs: Math.ceil(full.roomAt - now),
      fullAgainMs: Math.ceil(full.fullAgainAt - now),
    };
  }
}

/** Whoever is told a time in a block is out, and so is everybody where each request counts 1 and nobody waits. */
function saysItForAll({ limit, settings }: ClaimPart): boolean {
  if (limit.block !== undefined) return true;
  return !hasPlaces(limit.kind) && settings.unit === undefined && settings.wait === undefined;
}
