import { LimitKind, type LimitSettings } from "../limits/limit.js";
import { adviseOnLargest, type CheckedSize, isUsable, roundSize } from "../limits/size.js";
import { plainObject } from "../platform/plain-object.js";
import { ignoreRejection } from "../platform/promises.js";
import { describe } from "../reports/describe.js";
import { NoticeCode } from "../reports/notice.js";
import type { NoticeContent } from "../reports/notices.js";
import type { ClaimPart } from "./claim.js";

/** The numbers of a limit for one caller. */
export interface Sizes {
  readonly size: number;
  /** Absent when it is the size itself. */
  readonly burst: number | undefined;
  /** What this process may count alone. Absent when it is the same as in the store. */
  readonly inProcess: number | undefined;
}

/** Tells the app what it says about a limit for one caller, and what can't be used. */
export type Report = (problem: {
  readonly content: NoticeContent;
  readonly error?: unknown;
}) => void;

/** The numbers for this caller. Where a function gives none, the fallback holds, and that is reported. */
export function readSizes(
  { size, burst, countInProcess, fallback = 0 }: LimitSettings,
  who: unknown,
  isNamed: boolean,
  report: Report,
): Sizes {
  const read = (from: CheckedSize | undefined, what: string, otherwise: number | undefined) =>
    typeof from === "function"
      ? readFunction(from, who, isNamed, what, otherwise, report)
      : readNumber(from, who);
  if (isNamed) reportUnknownPlan(size, who, report);
  const ownBurst = read(burst, "the burst", undefined);
  return {
    size: read(size, "the limit", fallback) ?? fallback,
    // A burst of 0 would let nobody through, ever.
    burst: ownBurst === 0 ? 1 : ownBurst,
    inProcess: read(countInProcess, "countInProcess", undefined),
  };
}

function readFunction(
  size: (who: unknown) => unknown,
  who: unknown,
  isNamed: boolean,
  what: string,
  otherwise: number | undefined,
  report: Report,
): number | undefined {
  if (!isNamed) return otherwise;
  const holds = otherwise === undefined ? "the limit's own number" : `the fallback of ${otherwise}`;
  try {
    const amount = size(who);
    const tooLarge = adviseOnLargest(amount);
    if (isUsable(amount)) {
      if (tooLarge !== "")
        report({ content: unusable(`${what} came out as ${amount}${tooLarge}`) });
      return roundSize(amount);
    }
    report({
      content: unusable(`${what} came out as ${describe(amount)}, so ${holds} holds${tooLarge}`),
    });
  } catch (error) {
    report({ content: unusable(`the function for ${what} threw, so ${holds} holds`), error });
  }
  return otherwise;
}

/**
 * Open work that waits goes by the size of now, since somebody may have raised it because of it. When its function gives
 * no number any more, the size stays that it came with.
 */
export function readSizeAgain({ settings, givenCaller, isNamed }: ClaimPart): number | undefined {
  if (settings.kind !== LimitKind.CONCURRENCY || !isNamed || typeof settings.size !== "function")
    return undefined;
  try {
    const amount = settings.size(givenCaller);
    if (isUsable(amount)) return roundSize(amount);
    ignoreRejection(amount);
    return undefined;
  } catch {
    return undefined;
  }
}

type NumberOrPlans = Exclude<CheckedSize, (who: unknown) => unknown>;

function readNumber(size: NumberOrPlans | undefined, who: unknown): number | undefined {
  if (typeof size !== "object") return size;
  const plan = planName(who);
  return plan !== undefined && Object.hasOwn(size, plan) ? size[plan] : smallestPlan(size);
}

function planName(who: unknown): string | undefined {
  const plan =
    typeof who === "object" && who !== null ? (who as { readonly plan?: unknown }).plan : undefined;
  if (typeof plan === "string") return plan === plainObject["plan"] ? undefined : plan;
  ignoreRejection(plan);
  return undefined;
}

/** The smallest number above 0: it limits, and nobody is shut out by a plan `suspended: 0`. */
function smallestPlan(plans: Readonly<Record<string, number>>): number {
  const above = Object.values(plans).filter((amount) => amount > 0);
  return above.length === 0 ? 0 : Math.min(...above);
}

function reportUnknownPlan(size: CheckedSize, who: unknown, report: Report): void {
  if (typeof size !== "object") return;
  const plan = planName(who);
  if (plan !== undefined && Object.hasOwn(size, plan)) return;
  const given =
    plan === undefined ? "no plan was given" : `there is no plan "${plan.slice(0, 60)}"`;
  report({
    content: unusable(
      `${given}, so the smallest one holds, ${smallestPlan(size)}. The plans are ${Object.keys(size).join(", ")}`,
    ),
  });
}

function unusable(message: string): NoticeContent {
  return { code: NoticeCode.SIZE_UNUSABLE, message };
}
