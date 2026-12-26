import { LimitKind } from "limitwell";
import { REMEMBER_CALLS_MS, type StoreCheck, type StoreLimit } from "limitwell/store";
import { packedForm } from "../count-text.js";
import { fieldOfCall } from "../first-answer.js";
import { LONGER_MS } from "../keys.js";
import { limitKeys } from "../limits.js";
import { hasWaited } from "../next-server.js";
import { TIME } from "../time.js";
import { exactKind } from "./exact.js";
import type { ShortKind } from "./limit-lines.js";
import { OPEN_WORK } from "./open-work.js";
import { PACE } from "./pace.js";

/** With a few times as many Redis couldn't compile the text, since a function of Lua has at most 200 names. */
const MOST_LIMITS = 8;
/** Longer than any real period, and far below what Redis can add to the time of today. */
const LONGEST_MS = 1e12;

/** The first number that the short script answers. */
export const ShortOutcome = {
  REFUSED: 0,
  ADMITTED: 1,
  /** This check was charged before, and only the large script can tell what it was answered. */
  CAME_BEFORE: 2,
  /** This work has its place already, so it was charged nothing now. */
  HAS_PLACE: 3,
} as const;

/** A limit of a request, and where it stands there. */
export interface ShortLimit {
  readonly limit: StoreLimit;
  readonly position: number;
}

/** What is the same for every check of these limits. */
export interface ShortForm {
  readonly script: string;
  /** In the order in which the script has them. */
  readonly limits: readonly ShortLimit[];
  readonly hasOpenWork: boolean;
  readonly keepsCall: boolean;
  /** What the script has to know about the limits beside their keys. */
  readonly values: readonly string[];
}

interface AskedShort extends ShortLimit {
  readonly kind: ShortKind;
}

/** By the kinds of the limits, in the order in which they were asked. */
const texts = new Map<string, string>();

/** For the short script, which decides rates and open work that count 1. Nothing when one of the limits needs more than that. */
export function findShortForm(limits: readonly StoreLimit[]): ShortForm | undefined {
  if (limits.length === 0 || limits.length > MOST_LIMITS) return undefined;
  const asked: AskedShort[] = [];
  let name = "";
  for (const limit of limits) {
    const kind = findKind(limit);
    if (kind === undefined) return undefined;
    asked.push({ limit, position: asked.length, kind });
    name += `${kind.order},`;
  }
  if (asked.length > 1) asked.sort((one, other) => one.kind.order - other.kind.order);
  const values: string[] = [];
  for (const { limit, kind } of asked)
    for (const value of kind.values(limit)) values.push(String(value));
  const { hasOpenWork, keepsCall } = findNeeds(asked);
  return { script: findScript(name, asked), limits: asked, hasOpenWork, keepsCall, values };
}

/** The keys of one check, beside those that are the same in the large script. */
export interface CheckKeys {
  /** Those of the limits, in the order of the form. */
  readonly limits: readonly string[];
  /** Where the check is remembered, if the form keeps it. */
  readonly call: string | undefined;
  /** What Redis can forget now. */
  readonly answered: string | undefined;
}

/** Puts the keys and arguments of one check behind `command`. */
export function fillIn(
  command: string[],
  { hasOpenWork, values }: ShortForm,
  { limits, call, answered }: CheckKeys,
  { process, number, placeLastsMs }: Omit<StoreCheck, "limits">,
): void {
  const others = (call === undefined ? 0 : 1) + (answered === undefined ? 0 : 1);
  command.push(String(limits.length + others));
  if (call !== undefined) command.push(call);
  command.push(...limits);
  if (answered !== undefined) command.push(answered);
  if (hasOpenWork) command.push(placeName(process, number), String(placeLastsMs));
  if (call !== undefined) command.push(String(fieldOfCall(number)));
  command.push(...values);
}

export function placeName(process: string, check: number): string {
  return `${process}.${check}`;
}

function findKind(limit: StoreLimit): ShortKind | undefined {
  const { kind, units, size, enforced, tellFrees, block } = limit;
  if (units !== 1 || size < 1 || !enforced || tellFrees || block !== undefined) return undefined;
  // Only the large script knows the order of those who wait.
  if (hasWaited(limit)) return undefined;
  if (kind === LimitKind.CONCURRENCY) return OPEN_WORK;
  const { countsForMs, microsecondsPerUnit } = limit;
  if (kind !== LimitKind.RATE || countsForMs + (size * microsecondsPerUnit) / 1000 > LONGEST_MS)
    return undefined;
  return countsForMs === 0 ? PACE : exactKind(packedForm(limit));
}

/**
 * How a check is known that arrives again. A rate can't tell, and of work at two limits one place can have ended, so the
 * call is kept. A single limit on open work needs no more than its place, which can tell for as long as it is there.
 */
function findNeeds(limits: readonly AskedShort[]) {
  const hasOpenWork = limits.some(({ kind }) => kind === OPEN_WORK);
  return { hasOpenWork, keepsCall: !hasOpenWork || limits.length > 1 };
}

const READ_PLACE = `
local place, lastsMs = ARGV[1] .. ':1', tonumber(ARGV[2])`;

const FIND_PLACE = `
if redis.call('ZSCORE', KEYS[1], place) then return { ${ShortOutcome.HAS_PLACE} } end`;

function findCall(field: string): string {
  return `
if redis.call('HGET', KEYS[1], ${field}) then return { ${ShortOutcome.CAME_BEFORE} } end`;
}

function keepCall(field: string, kept: readonly string[]): string {
  return `
redis.call('HSET', KEYS[1], ${field}, cmsgpack.pack({ now, ${kept.join(", ")} }))
redis.call('PEXPIRE', KEYS[1], ${REMEMBER_CALLS_MS + LONGER_MS})`;
}

/**
 * The script that decides these limits together, as `CHECK` does, on the same counts.
 *
 * Keys: where the call is remembered if it is kept, those of each limit, and one to delete, if there is one. Arguments:
 * with open work its place and how long that lasts, then the name of the call if it is kept, and then the values of each
 * limit. Answers one of `ShortOutcome`. For an admission then when it was decided, in microseconds, and for an admission
 * and a refusal what `admission` or `refusal` says of each limit. Answers nothing, and has written nothing, where only the
 * large script has a rule.
 */
function findScript(name: string, limits: readonly AskedShort[]): string {
  const known = texts.get(name);
  if (known !== undefined) return known;
  const { hasOpenWork, keepsCall } = findNeeds(limits);
  let keysRead = keepsCall ? 1 : 0;
  let valuesRead = hasOpenWork ? 2 : 0;
  const field = keepsCall ? `ARGV[${++valuesRead}]` : "";
  const own = limits.map(({ limit, kind }, i) =>
    kind.write(
      i + 1,
      limitKeys(limit).map(() => `KEYS[${++keysRead}]`),
      kind.values(limit).map(() => `ARGV[${++valuesRead}]`),
    ),
  );
  // Last, since a full Redis takes every write that comes after one that needs no room. A replica deletes nothing.
  const forget = `if KEYS[${keysRead + 1}] then redis.pcall('DEL', KEYS[${keysRead + 1}]) end`;
  const text = `${TIME}${hasOpenWork ? READ_PLACE : ""}${keepsCall ? findCall(field) : FIND_PLACE}
${own.map(({ read }) => read).join("")}
if not (${own.map(({ hasRoom }) => hasRoom).join(" and ")}) then
${own.map(({ refuse }) => refuse).join("")}
${forget}
return { ${[ShortOutcome.REFUSED, ...own.flatMap(({ refusal }) => refusal)].join(", ")} }
end
${own.map(({ charge }) => charge).join("")}
${
  keepsCall
    ? keepCall(
        field,
        own.map(({ kept }) => kept),
      )
    : ""
}
${forget}
return { ${ShortOutcome.ADMITTED}, math.floor(now * 1000 + 0.5), ${own.flatMap(({ admission }) => admission).join(", ")} }
`;
  texts.set(name, text);
  return text;
}
