import type { Override } from "../claims/override.js";
import type { Duration } from "../limits/duration.js";
import { durationMs } from "../limits/duration.js";
import { type LimitSettings, readSettings } from "../limits/limit.js";
import { LimitError } from "../limits/limit-error.js";
import { checkFunction, readOptions } from "../limits/own-options.js";
import { describe } from "../reports/describe.js";
import type { Notice } from "../reports/notice.js";
import type { Observer } from "../reports/observer.js";
import type { Store } from "../stores/store.js";
import type { LimitMap } from "./who.js";

/** What holds for all limits of one `defineLimits`. */
export interface LimitsOptions {
  /** Tells several limiters of one app apart in the store and in reports: letters, digits, `.`, `_` and `-`. Default: `"limits"`. */
  name?: string | undefined;
  /** Where the counts are kept. Default: the memory of this process, which is reported once in production. */
  store?: Store | undefined;
  /**
   * Where notices go. Default: the log of the app, if a package for its framework knows it, else `console.warn`. Each kind at
   * once, then at most once an hour with how many there were.
   */
  log?: ((notice: Notice) => void) | undefined;
  /** Gets every decision and every notice. */
  observe?: readonly Observer[] | undefined;
  /** Read on every request, also on those that wait: they get through when it is switched to `LOG_ONLY` or `OFF`. */
  override?: (() => Override | undefined) | undefined;
  /**
   * After this time, work counts as forgotten: what it holds is given back, and that is reported. Looked at every
   * 10 seconds. Default: 15 minutes. At a route the time starts anew while bytes move, in or out: an upload, a
   * download, a WebSocket. One that went silent ends at the latest after twice this time.
   */
  longestWork?: Duration | undefined;
}

const STORE_CALLS = ["check", "finish", "renew", "pause", "inspect", "reset"] as const;
const OBSERVER_CALLS = [
  "decision",
  "notice",
  "ended",
  "start",
] as const satisfies readonly (keyof Observer)[];
const NAMES = ["name", "store", "log", "observe", "override", "longestWork"] as const;
/** The name of a set of limits to which the app gave none. */
export const DEFAULT_NAME = "limits";
const LIMITER_NAME = /^[\w.-]{1,64}$/;
const LIMIT_NAME = /^[A-Za-z][\w-]*$/;
const DEFAULT_LONGEST_WORK: Duration = { minutes: 15 };

export interface CheckedOptions {
  readonly name: string;
  readonly store: Store | undefined;
  readonly log: LimitsOptions["log"];
  readonly observers: readonly Observer[];
  readonly override: (() => unknown) | undefined;
  readonly longestWorkMs: number;
}

export function readLimitsOptions(options: LimitsOptions | undefined): CheckedOptions {
  const own = readOptions(options, NAMES, "defineLimits()") as LimitsOptions;
  const { name = DEFAULT_NAME, store, log, observe = [], override } = own;
  if (typeof name !== "string" || !LIMITER_NAME.test(name))
    throw new LimitError(
      `The name ${describe(name)} becomes a part of every key, so it may hold up to 64 letters, digits, ".", "_" and "-"`,
    );
  if (store !== undefined) checkStore(store);
  if (log !== undefined) checkFunction("log", log, "(notice) => logger.warn(notice)");
  if (override !== undefined) checkFunction("override", override, "() => Override.LOG_ONLY");
  if (!Array.isArray(observe))
    throw new LimitError("`observe` takes a list, such as [prometheus(registry)]");
  observe.forEach(checkObserver);
  const longestWorkMs = durationMs(own.longestWork ?? DEFAULT_LONGEST_WORK, "`longestWork`");
  return { name, store, log, observers: observe, override, longestWorkMs };
}

/** One that hears nothing would only be missed when somebody looks for its numbers. */
function checkObserver(observer: unknown): void {
  const heard = observer as Partial<Record<string, unknown>> | null | undefined;
  if (OBSERVER_CALLS.some((call) => typeof heard?.[call] === "function")) return;
  const hint = typeof observer === "function" ? ". Call it, such as prometheus(registry)" : "";
  throw new LimitError(
    `\`observe\` got ${describe(observer)}, which is no observer: it has none of ${OBSERVER_CALLS.join(", ")}${hint}`,
  );
}

function checkStore(store: Partial<Store>): void {
  if (typeof store !== "object" || store === null || typeof store.check !== "function")
    throw new LimitError(
      `\`store\` is no store, it is ${describe(store)}. Pass memory(), or one for several processes, such as redis(client, { app: "shop" }) of @limitwell/store-redis`,
    );
  const missing = STORE_CALLS.find((call) => typeof store[call] !== "function");
  if (missing !== undefined)
    throw new LimitError(
      `The store has no \`${missing}\`. Every store has ${STORE_CALLS.join(", ")}`,
    );
  const { keptIn, findNotices, onNotice } = store;
  if (findNotices !== undefined) checkFunction("findNotices", findNotices, "async () => []");
  if (onNotice !== undefined) checkFunction("onNotice", onNotice, "(tell) => undefined");
  if (keptIn === undefined) return;
  const example = '() => ({ client: pool, name: "limits" })';
  checkFunction("keptIn", keptIn, example);
  // A text such as the address of the client would be another one for each store.
  const { client, name } = keptIn.call(store) ?? {};
  if (Object(client) !== client || typeof name !== "string")
    throw new LimitError(`\`keptIn\` answers the client itself and a name, such as ${example}`);
}

export function readLimits(limits: LimitMap): ReadonlyMap<string, LimitSettings> {
  const entries = Object.entries(limits);
  if (entries.length === 0)
    throw new LimitError(
      "defineLimits() got no limit. Write one, such as { perUser: rate(100, { minutes: 1 }) }",
    );
  const settings = new Map(
    entries.map(([name, limit]) => [checkName(name), readSettings(limit, name)] as const),
  );
  for (const [name, { wait }] of settings) checkCallerFrom(name, wait?.callerFrom, settings);
  return settings;
}

function checkCallerFrom(
  name: string,
  callerFrom: string | undefined,
  limits: ReadonlyMap<string, LimitSettings>,
): void {
  if (callerFrom === undefined) return;
  const others = [...limits.keys()].filter((other) => other !== name);
  if (others.includes(callerFrom)) return;
  const problem =
    callerFrom === name ? "that is the limit itself" : `there is no limit called "${callerFrom}"`;
  throw new LimitError(
    `${name} takes its callers from "${callerFrom}", and ${problem}. ${others.length === 0 ? "Leave callerFrom out" : `Write one of ${others.join(", ")}`}`,
  );
}

function checkName(name: string): string {
  if (!LIMIT_NAME.test(name))
    throw new LimitError(
      `"${name}" can't name a limit. A name begins with a letter, and holds letters, digits, "_" and "-"`,
    );
  return name;
}
