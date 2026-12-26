import { LimitKind } from "limitwell";
import type { StoreLimit } from "limitwell/store";
import { packedForm } from "./count-text.js";

/** Whether the work of a limit has a place there until it ends. */
export function hasPlaces(kind: LimitKind): boolean {
  return kind === LimitKind.CONCURRENCY || kind === LimitKind.FAILURES;
}

/** The keys and arguments of a limit, in the order in which `LIMITS` reads them. */
export function limitKeys({ kind, key, block }: StoreLimit): readonly string[] {
  if (kind === LimitKind.QUOTA) return [`${key}:period`];
  const keys: string[] = [];
  if (kind !== LimitKind.CONCURRENCY) keys.push(key);
  if (hasPlaces(kind)) keys.push(`${key}:places`);
  if (block !== undefined) keys.push(`${key}:block`);
  return keys;
}

export function limitArguments(limit: StoreLimit): readonly (string | number)[] {
  const { block, periods = [] } = limit;
  return [
    limit.kind,
    limit.units,
    limit.size,
    limit.microsecondsPerUnit,
    limit.countsForMs,
    limit.groupMs,
    limit.enforced ? 1 : 0,
    limit.tellFrees ? 1 : 0,
    ...(block === undefined ? [0] : [block.firstMs, block.mostMs]),
    ...(limit.countsForMs > 0 ? [packedForm(limit)] : []),
    ...periods,
  ];
}

/** Reads limits. A limit has a key only for what is stored of it. */
export const LIMITS = `
local keysRead, argumentsRead = 0, 0

local function nextKey()
  keysRead = keysRead + 1
  return KEYS[keysRead]
end

local function nextArgument()
  argumentsRead = argumentsRead + 1
  return ARGV[argumentsRead]
end

local function readLimit()
  local at = argumentsRead + 1
  local limit = {
    kind = ARGV[at],
    units = tonumber(ARGV[at + 1]),
    size = tonumber(ARGV[at + 2]),
    microsecondsPerUnit = tonumber(ARGV[at + 3]),
    countsForMs = tonumber(ARGV[at + 4]),
    groupMs = tonumber(ARGV[at + 5]),
    enforced = ARGV[at + 6] == '1',
    tellFrees = ARGV[at + 7] == '1',
    blockFirstMs = tonumber(ARGV[at + 8]),
  }
  argumentsRead = at + 8
  if limit.blockFirstMs > 0 then limit.blockMostMs = tonumber(nextArgument()) end
  if limit.kind == '${LimitKind.QUOTA}' then
    limit.periodKey = nextKey()
    limit.periods = {}
    for i = 1, 4 do limit.periods[i] = tonumber(nextArgument()) end
    return limit
  end
  if limit.kind ~= '${LimitKind.CONCURRENCY}' then
    limit.countKey = nextKey()
    if limit.countsForMs > 0 then limit.packedForm = tonumber(nextArgument()) end
  end
  if limit.kind ~= '${LimitKind.RATE}' then limit.placesKey = nextKey() end
  if limit.blockMostMs then limit.blockKey = nextKey() end
  return limit
end

local function readLimits()
  local limits = {}
  while argumentsRead < #ARGV do limits[#limits + 1] = readLimit() end
  return limits
end
`;
