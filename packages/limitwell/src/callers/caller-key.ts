import { everyone } from "../limits/caller.js";
import { shortHash } from "../platform/hash.js";
import { ignoreRejection } from "../platform/promises.js";
import { describe } from "../reports/describe.js";
import { NoticeCode } from "../reports/notice.js";
import type { NoticeContent } from "../reports/notices.js";
import { readIpAddress } from "./ip-address.js";

/** What callers are called in the keys of their counts. */
export interface CallerNames {
  readonly everyone: string;
  readonly nameless: string;
  readonly keyFor: (name: string) => string;
}

/** For every store that others can read. The two words are shorter than any hash, so no caller is ever taken for them. */
export const HASHED_NAMES: CallerNames = {
  everyone: "everyone",
  nameless: "nameless",
  keyFor: shortHash,
};

/** A key that begins with it is no name, and a name that begins with it is hashed. So none is ever taken for another. */
const NO_NAME = "#";
const LONGEST_NAME = 64;

/** For the memory of this process, where nobody else reads them: a hash costs more than everything else about a request. */
export const PLAIN_NAMES: CallerNames = {
  everyone: `${NO_NAME}everyone`,
  nameless: `${NO_NAME}nameless`,
  keyFor: (name) => (isKeptAsItIs(name) ? name : NO_NAME + shortHash(name)),
};

function isKeptAsItIs(name: string): boolean {
  return name.length <= LONGEST_NAME && !name.startsWith(NO_NAME);
}

/** A caller as the store gets to know it. */
export interface KnownCaller {
  /** Stands for the caller in every key. */
  readonly key: string;
  readonly isNamed: boolean;
  readonly isEveryone: boolean;
  /** What a person should know about how this caller was named. */
  readonly problem: NoticeContent | undefined;
}

/** What tells a person of the mistake that this name looks like. */
function findMistake(name: string): ((name: string) => NoticeContent) | undefined {
  // Every request comes by here, and one look at a letter is all that most names need.
  if (name[0] !== "[" && name[name.length - 1] !== "d") return undefined;
  if (isRawIpv6(name)) return tellRawIpv6;
  // As `user:undefined` comes from `user:${user.id}` without a user, and `[object Object]` from an object.
  return /\bundefined$|^\[object /.test(name) ? looksWrong : undefined;
}

/**
 * All addresses of the open internet begin with 2 or 3. Only names that end in "d" are asked about here, which is one
 * address in sixteen. So an app hears of this mistake after some visitors, and most requests pay nothing for it.
 */
function isRawIpv6(name: string): boolean {
  const mayBe = name[4] === ":" && (name[0] === "2" || name[0] === "3");
  return mayBe && readIpAddress(name) !== undefined;
}

export function isEveryone(who: unknown): boolean {
  return readId(who) === everyone;
}

/** The key among `PLAIN_NAMES`. Nothing when somebody has to be told something about this name. */
export function findPlainKey(who: unknown): string | undefined {
  // First, since most callers are a text.
  if (typeof who === "string")
    return who === "" || findMistake(who) !== undefined ? undefined : PLAIN_NAMES.keyFor(who);
  const id = readId(who);
  if (id === everyone) return PLAIN_NAMES.everyone;
  return isCallerId(id) ? findPlainKey(String(id)) : undefined;
}

/**
 * Who is counted. A caller without a name is counted too, or anybody could leave a limit by having none:
 * by `address` when it is known, and else together with all others who have no name.
 */
export function knowCaller(
  who: unknown,
  names: CallerNames,
  nameless?: () => unknown,
): KnownCaller {
  const id = readId(who);
  if (id === everyone)
    return { key: names.everyone, isNamed: true, isEveryone: true, problem: undefined };
  if (!isCallerId(id)) {
    ignoreCaller(who);
    return knowNameless(who, names, nameless);
  }
  const name = String(id);
  const problem = findMistake(name)?.(name);
  return { key: names.keyFor(name), isNamed: true, isEveryone: false, problem };
}

/** For a question that is refused before its callers are read. One can be a promise, whose rejection would end the process. */
export function ignoreCallers(who: Readonly<Record<string, unknown>>): void {
  for (const caller of Object.values(who)) ignoreCaller(caller);
}

/** For a caller about whom nobody asks any further. */
export function ignoreCaller(who: unknown): void {
  ignoreRejection(who);
  if (typeof who !== "object" || who === null) return;
  const { id, plan } = who as { readonly id?: unknown; readonly plan?: unknown };
  ignoreRejection(id);
  ignoreRejection(plan);
}

function readId(who: unknown): unknown {
  return typeof who === "object" && who !== null ? (who as { readonly id?: unknown }).id : who;
}

function knowNameless(who: unknown, names: CallerNames, nameless?: () => unknown): KnownCaller {
  const isObject = typeof who === "object" && who !== null;
  const said = nameless?.();
  const address = typeof said === "string" ? said : undefined;
  return {
    key: address === undefined ? names.nameless : names.keyFor(address),
    isNamed: false,
    isEveryone: false,
    problem: {
      code: NoticeCode.CALLER_MISSING,
      message: `${isObject ? "the object that names the caller has no usable `id`" : "nobody was named"}, so ${address === undefined ? "all requests without a name count as one caller" : "the address counts instead"}. Name a caller, or write \`skip\` when this limit isn't for this one`,
    },
  };
}

function isCallerId(id: unknown): id is string | number | bigint {
  if (typeof id === "number") return Number.isFinite(id);
  return typeof id === "bigint" || (typeof id === "string" && id !== "");
}

/** Without the address, since it is somebody's. */
function tellRawIpv6(): NoticeContent {
  return {
    code: NoticeCode.CALLER_IS_RAW_IPV6,
    message:
      "the caller is an IPv6 address as it came. One home has countless of them, and each counts as somebody new. Write `addressKey(address)`",
  };
}

function looksWrong(name: string): NoticeContent {
  return {
    code: NoticeCode.CALLER_MISSING,
    topic: "looks wrong",
    message: `the caller is called ${describe(name)}, which looks like a mistake. It counts under that name, together with everybody else who gets it`,
  };
}
