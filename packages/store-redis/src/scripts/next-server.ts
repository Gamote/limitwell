import type { StoreLimit } from "limitwell/store";
import { LONGER_MS, TOTAL, WRITTEN } from "./keys.js";

/** The turn ends so long after the last look of whoever has it. So a server that has died doesn't keep the others back. */
const TURN_LASTS_MS = 600;
/** Nobody gives way to somebody who has waited only a little longer, since the place is empty until that one looks. */
const GIVES_WAY_AFTER_MS = 1000;
/** Whoever is next looks again after a quarter of the time that has passed since work last began, within these bounds. */
const NEXT_LOOKS_MS = { least: 50, most: 250 } as const;
/** The others look when the turn ends, or after so long. */
const OTHERS_LOOK_MS = 500;
/** One who comes to the front of a line this soon after the one before counts as the same, which spares Redis a write. */
const SAME_SINCE_MS = 50;
/** How long a set lives in which there is only whose turn it is. */
const LIVES_WITHOUT_PLACES_MS = TURN_LASTS_MS + LONGER_MS;

/** Can requests wait there for open work to end? Then it matters which server is next. */
export function hasLine({ waitedMs }: StoreLimit): boolean {
  return waitedMs !== undefined;
}

export function hasWaited({ waitedMs = 0 }: StoreLimit): boolean {
  return waitedMs > 0;
}

/** Come before all other arguments of a script with `NEXT_SERVER`: who asks, and how long somebody has waited at each limit. */
export function turnArguments(limits: readonly StoreLimit[], server: string): readonly string[] {
  return [server, limits.map(({ waitedMs }) => waitedMs ?? "").join()];
}

/**
 * Which server gets the next place of a limit: the one whose first in line has waited longest. A member among the open
 * places says so, "next:server:since:units:last:0". `units` is how many that one needs, and `last` the server that was
 * let in last. "-" stands for none. Its score is the time at which the turn ends, below 0. So to every script that knows
 * no order it is a place of 0 units that is over: the short one leaves the check to the large one, as ever.
 */
export const NEXT_SERVER = `
local me, waitedMs = nextArgument(), {}
for ms in string.gmatch(nextArgument() .. ',', '([^,]*),') do waitedMs[#waitedMs + 1] = tonumber(ms) or false end

local function readTurn(places)
  local member, score = unpack(places.turn or {})
  local endsAt = member and -score or 0
  -- One that lasts longer than any was written before the clock went back.
  if endsAt <= now or endsAt > now + ${TURN_LASTS_MS} then
    return { member = member, server = '-', since = 0, units = 0, last = '-', endsAt = 0 }
  end
  local server, since, units, last = string.match(member, '^next:([^:]+):(%d+):(%d+):([^:]+):0$')
  return { member = member, server = server, since = tonumber(since), units = tonumber(units), last = last, endsAt = endsAt }
end

-- A full Redis doesn't take it, and then each server goes on as if there were no others.
local function writeTurn(limit, turn, count)
  local member = string.format('next:%s:%.0f:%.0f:%s:0', turn.server, turn.since, turn.units, turn.last)
  if turn.member and (turn.endsAt == 0 or turn.member ~= member) then redis.pcall('ZREM', limit.placesKey, turn.member) end
  if turn.endsAt == 0 then return end
  redis.pcall('ZADD', limit.placesKey, -turn.endsAt, member)
  -- With a place there the set lives longer than that.
  if count.places.openUnits == 0 then redis.pcall('PEXPIRE', limit.placesKey, ${LIVES_WITHOUT_PLACES_MS}) end
end

-- Leaves the room to the server that is next, where there isn't enough for both. That one may need more than is free yet,
-- and would never get it if others took what is there.
local function giveWay(limit, turn, count, since)
  if turn.server == '-' or turn.server == me or turn.since + ${GIVES_WAY_AFTER_MS} > since then return end
  if turn.units + limit.units > limit.size - count.openUnits then count.openUnits = limit.size end
end
`;

/** For the end of the last work at a limit where requests can wait. Without anybody who waits, only two numbers are left. */
export function removeAllButTurn(placesKey: string): string {
  return `if redis.call('ZCARD', ${placesKey}) == 2 then redis.call('DEL', ${placesKey})
    else
      redis.call('ZREM', ${placesKey}, '${TOTAL}', '${WRITTEN}')
      redis.call('PEXPIRE', ${placesKey}, ${LIVES_WITHOUT_PLACES_MS})
    end`;
}

/** What a check changes about it. */
export const TURN_AFTER_CHECK = `
local function passTurn(turn, isAdmitted, hadRoom)
  if isAdmitted then turn.last = me end
  -- It got in, or another limit has refused it, and it waits there from now on.
  if turn.server == me and hadRoom then
    turn.server, turn.since, turn.units, turn.endsAt = '-', 0, 0, now + ${TURN_LASTS_MS}
  end
end
`;

/** What a look changes about it: takes the turn when nobody has waited longer, and answers when to look again. */
export const TURN_AFTER_LOOK = `
local function takeTurn(limit, turn, count, since)
  if turn.server ~= '-' and turn.server ~= me and turn.since < since then
    return math.min(${OTHERS_LOOK_MS}, math.ceil(turn.endsAt - now))
  end
  if turn.server == me and math.abs(turn.since - since) < ${SAME_SINCE_MS} then since = turn.since end
  turn.server, turn.since, turn.units, turn.endsAt = me, since, limit.units, now + ${TURN_LASTS_MS}
  writeTurn(limit, turn, count)
  -- Whether other servers work there is unknown, so the limiter looks at its own pace.
  if turn.last == '-' then return '' end
  -- The end of its own work wakes a server at once.
  if turn.last == me then return ${NEXT_LOOKS_MS.most} end
  local began = redis.call('ZSCORE', limit.placesKey, '${WRITTEN}')
  local ranMs = began and now - (began - ABOVE_TIMES) or 0
  return math.max(${NEXT_LOOKS_MS.least}, math.min(${NEXT_LOOKS_MS.most}, math.floor(ranMs / 4)))
end
`;
