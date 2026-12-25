import type { BlockSettings } from "../limits/block.js";
import { type Calendar, UsualDay } from "../limits/calendar.js";
import { StoreDown } from "../limits/choices.js";
import { durationInWords, inLargestUnit } from "../limits/duration.js";
import { LimitKind, type LimitSettings } from "../limits/limit.js";
import type { CheckedSize } from "../limits/size.js";
import { describeNumber } from "../reports/describe.js";
import type { Limiter } from "./limiter.js";

export interface ExplainedRoute {
  readonly name: string;
  readonly limits: readonly string[];
  readonly cost?: string | undefined;
}

/** Every limit in plain words, and which routes have to pass it. */
export function explain(
  { name, limits, access }: Limiter,
  routes: readonly ExplainedRoute[],
): string {
  const { store } = access;
  const where = access.canFail
    ? `counted in ${store.name ?? "the store"}, a request waits at most ${access.deadlineMs} ms for it`
    : "counted in the memory of this process";
  const width = Math.max(...[...limits.keys()].map((limit) => limit.length)) + 3;
  const about = [...limits].map(([limit, settings]) => {
    const [first, ...more] = explainLimit(settings, access.canFail);
    return [`${limit.padEnd(width)}${first}`, ...more.map((line) => " ".repeat(width) + line)];
  });
  const many = limits.size === 1 ? "1 limit" : `${limits.size} limits`;
  const parts = [`${name}: ${many}, ${where}`, about.flat().join("\n"), explainRoutes(routes)];
  return parts.filter((part) => part !== "").join("\n\n");
}

function explainRoutes(routes: readonly ExplainedRoute[]): string {
  const width = Math.max(0, ...routes.map(({ name }) => name.length)) + 3;
  return routes
    .map(({ name, limits, cost }) => {
      const passes = limits.length === 0 ? "no limit" : limits.join(", ");
      return `${name.padEnd(width)}${passes}${cost === undefined ? "" : `. Costs ${cost}`}`;
    })
    .join("\n");
}

function explainLimit(settings: LimitSettings, canStoreFail: boolean): readonly string[] {
  return [
    `${settings.logOnly ? "LOG ONLY. " : ""}${explainSize(settings)}`,
    ...(settings.logOnly ? [] : [explainNoRoom(settings), ...explainBlock(settings.block)]),
    ...(canStoreFail ? [explainStoreDown(settings)] : []),
  ];
}

function explainSize(settings: LimitSettings): string {
  const { kind, size, periodMs, calendar, pace, burst, fallback, unit } = settings;
  const counted = kind === LimitKind.FAILURES ? "failure" : "request";
  const units = unit ?? (size === 1 ? counted : `${counted}s`);
  const many = `${explainAmount(size)} ${units}`;
  const otherwise =
    fallback === undefined ? "" : `. ${describeNumber(fallback)} when the function gives no number`;
  if (kind === LimitKind.CONCURRENCY) return `${many} open at once for each caller${otherwise}`;
  if (calendar !== undefined)
    return `${many} a ${calendar.every.toLowerCase()} for each caller. ${explainBeginning(settings, calendar)}${otherwise}`;
  const period = explainPeriod(periodMs);
  const each = `${many} ${period.each} for each caller`;
  if (!pace) return `${each}, never more in any ${period.name}${otherwise}`;
  const atOnce =
    burst === undefined ? "all of them at once" : `up to ${explainAmount(burst)} at once`;
  const [most, extra] = [size, burst ?? size];
  const atMost =
    typeof most === "number" && typeof extra === "number" && most > 0
      ? `. In any ${period.name} at most ${describeNumber(most + extra - 1)}`
      : "";
  return `${each}, ${atOnce}${atMost}${otherwise}`;
}

function explainBeginning({ begins }: LimitSettings, { every, timeZone }: Calendar): string {
  const day = begins === undefined ? UsualDay[every] : " on a day of their own";
  return `All of it is there again${day} at midnight (${timeZone})`;
}

function explainAmount(size: CheckedSize): string {
  if (typeof size === "number") return describeNumber(size);
  if (typeof size === "function") return "a function of the caller says how many";
  return Object.entries(size)
    .map(([plan, amount]) => `${describeNumber(amount)} (${plan})`)
    .join(", ");
}

/** `a minute` and `minute`, or `in 15 minutes` and `15 minutes`. */
function explainPeriod(ms: number): { readonly each: string; readonly name: string } {
  const { amount, unit } = inLargestUnit(ms);
  if (amount === 1) return { each: `${unit === "hour" ? "an" : "a"} ${unit}`, name: unit };
  return { each: `in ${durationInWords(ms)}`, name: durationInWords(ms) };
}

function explainNoRoom({ kind, wait, defaults }: LimitSettings): string {
  const mark = defaults.has("overLimit") ? " (default)" : "";
  const [full, forWhat] =
    kind === LimitKind.CONCURRENCY
      ? ["Full", ""]
      : ["Over it", kind === LimitKind.FAILURES ? " for attempts that are still undecided" : ""];
  if (wait === undefined) return `${full}: refused${mark}`;
  const numbers = [
    wait.perCaller === undefined ? [] : `${wait.perCaller} for each caller`,
    wait.total === undefined ? [] : `${describeNumber(wait.total)} in all`,
    wait.takeTurns ? "callers take turns where they share it" : [],
  ].flat();
  const many = numbers.length === 0 ? "" : ` (${numbers.join(", ")})`;
  return `${full}: waits up to ${durationInWords(wait.upToMs)}${forWhat}${many}, then refused${mark}`;
}

function explainBlock(block: BlockSettings | undefined): readonly string[] {
  if (block === undefined) return [];
  const { firstMs, mostMs } = block;
  const longer =
    mostMs === firstMs ? "" : `, each time twice as long, up to ${durationInWords(mostMs)}`;
  return [`Then kept out for ${durationInWords(firstMs)}${longer}`];
}

function explainStoreDown(settings: LimitSettings): string {
  const { whenStoreDown, countInProcess, size, defaults } = settings;
  const mark = defaults.has("whenStoreDown") ? " (default)" : "";
  const says = {
    [StoreDown.ALLOW]: "let through",
    [StoreDown.REFUSE]: "refused",
    [StoreDown.COUNT_IN_PROCESS]: `each process counts alone, ${explainAmount(countInProcess ?? size)}${explainLastSeen(settings)}`,
  };
  return `Store away: ${says[whenStoreDown]}${mark}`;
}

/** What it knows already when it begins to count alone. */
function explainLastSeen({ calendar, countInProcess, block, logOnly }: LimitSettings): string {
  if (block !== undefined && !logOnly) return ", and whoever is kept out stays out";
  return calendar !== undefined && countInProcess === undefined ? ", from what it saw last" : "";
}
