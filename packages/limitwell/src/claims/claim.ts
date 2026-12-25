import type { LimitSettings } from "../limits/limit.js";
import type { NoticePlace } from "../reports/notices.js";
import type { StoreLimit, StoreLimitAnswer } from "../stores/store.js";
import type { Charge } from "./charge.js";
import type { CountedBy } from "./counted-by.js";
import { onlyWatched } from "./store-limit.js";

/** What a claim asks of one limit. */
export interface ClaimPart {
  readonly name: string;
  readonly settings: LimitSettings;
  /** The caller as the app gave it. */
  readonly givenCaller: unknown;
  /** What stands for the caller in every key. */
  readonly caller: string;
  readonly isNamed: boolean;
  readonly isEveryone: boolean;
  /**
   * The caller again, at a rate that is the same for everybody. By that `memory()` finds a count sooner. Open work needs its
   * whole key anyway, so that it can end.
   */
  readonly foundBy: string | undefined;
  /** What it costs here, as the app said. The units of `limit` are fewer when that is more than any limit can be. */
  readonly cost: number;
  /** The limit as the store sees it. */
  limit: StoreLimit;
  /** The limit as this process sees it when it counts alone. */
  here: StoreLimit;
  /** The process has a number of its own then, from `countInProcess`. */
  readonly hasOwnNumberHere: boolean;
  /** The same request was let in here before, and has given it back. */
  readonly wasIn?: boolean;
}

/** Whom a call names at one limit. */
export type Named = Pick<ClaimPart, "name" | "caller" | "isEveryone">;

/** What came back when a claim was checked, or only looked at. */
export interface Checked {
  /** The number of the check, which names the places that it took. */
  readonly number: number;
  readonly by: CountedBy;
  readonly admitted: boolean;
  /** One for each part of the claim, in their order. Absent where nobody asked. */
  readonly limits: readonly (StoreLimitAnswer | undefined)[];
  /** The store may have done the check too, although nobody heard its answer. */
  readonly mayBeInStore: boolean;
  /** The limit that refuses everybody while the store is away. */
  readonly refusedAt?: ClaimPart | undefined;
}

/** What the same request holds from earlier questions, and can do without while it waits. */
export interface Holding {
  /** Answers with what it has given back. Never rejects. */
  giveBack(): Promise<readonly ClaimPart[]>;
}

/** What one call of `take`, `run` or `hold` asks for, on its way to an answer. */
export interface Claim {
  parts: readonly ClaimPart[];
  /** Whom the same request has named in its earlier questions. */
  readonly namedBefore: readonly Named[];
  route: NoticePlace["route"];
  /** When the request came, with its first question. Its place in every line goes by that. */
  readonly arrivedAt: number;
  /** When this question was asked. The time that it may wait begins here. */
  readonly askedAt: number;
  /** Absent once it was given back. */
  holding: Holding | undefined;
  /** While this says yes, it is refused instead of waiting. */
  mustNotWait: (() => boolean) | undefined;
  /** Asked when an answer of the store has come: has the caller left meanwhile? For whoever has no signal. */
  hasLeft: (() => boolean) | undefined;
  /** What came back when it was asked last. */
  lastCheck: Checked | undefined;
  /** What it was charged when it was let in. Absent until somebody has to know. */
  charge: Charge | undefined;
  hasWaited: boolean;
  /** It has its answer, or its caller has left. */
  isOver: boolean;
  /** Time spent in calls to the store. */
  storeMs: number;
}

/** Did its request come with this question? Then it stands behind everybody who waits already. */
export function isNew({ hasWaited, arrivedAt, askedAt }: Claim): boolean {
  return !hasWaited && arrivedAt === askedAt;
}

/**
 * To be called once its answer is told, since then nobody asks it about its request any more. These fields lead to all of a
 * framework's request, and a claim can outlive that: the store may be late with its answer, or V8 keeps it in old memory.
 */
export function forgetRequest(claim: Claim): void {
  claim.route = undefined;
  claim.holding = undefined;
  claim.mustNotWait = undefined;
  claim.hasLeft = undefined;
}

/** The part of a claim at the limit and caller of this key. */
export function partAt(claim: Claim, key: string): ClaimPart | undefined {
  return claim.parts.find((part) => part.limit.key === key);
}

export function resize(part: ClaimPart, size: number): void {
  if (part.limit.size === size) return;
  part.limit = { ...part.limit, size };
  if (!part.hasOwnNumberHere) part.here = part.limit;
}

/** From now on no limit refuses this claim. */
export function stopEnforcing({ parts }: Claim): void {
  for (const part of parts) {
    const { limit, here } = part;
    part.limit = onlyWatched(limit);
    part.here = here === limit ? part.limit : onlyWatched(here);
  }
}
