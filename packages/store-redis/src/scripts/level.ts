import { IN_FULL, LEVEL_ALONE } from "./count-text.js";

/** Units that drain at an even pace. */
export const LEVEL = `
local function msFor(units, microsecondsPerUnit) return units * microsecondsPerUnit / 1000 end
local function unitsIn(ms, microsecondsPerUnit) return ms * 1000 / microsecondsPerUnit end

local function readLevel(limit, text)
  local form = text and string.byte(text)
  if form == ${LEVEL_ALONE} or form == ${IN_FULL} then
    local used, at, microsecondsPerUnit, behind = struct.unpack('>ddd', text, 2)
    local pausedUntil = form == ${IN_FULL} and struct.unpack('>d', text, behind) or 0
    if used > 0 or pausedUntil > 0 then
      return {
        at = at,
        used = used,
        microsecondsPerUnit = microsecondsPerUnit,
        pausedUntil = pausedUntil > 0 and pausedUntil or nil,
        isStored = true,
      }
    end
  end
  return { at = now, used = 0, microsecondsPerUnit = limit.microsecondsPerUnit }
end

local function drainUntil(level, limit, at)
  if at > level.at then
    level.used = math.max(0, level.used - unitsIn(at - level.at, level.microsecondsPerUnit))
    level.at = at
  end
  if level.used == 0 and not level.pausedUntil then level.microsecondsPerUnit = limit.microsecondsPerUnit end
end

-- The clock went back: the level goes on from now, and the end of a pause goes with it.
local function turnBack(level)
  if now >= level.at then return end
  if level.pausedUntil then level.pausedUntil = level.pausedUntil - (level.at - now) end
  level.at = now
  level.isChanged, level.isTurnedBack = true, true
end

-- After a pause there is room for one request, and then for one after the other.
local function endPause(level, limit)
  local pausedUntil = level.pausedUntil
  if not pausedUntil or pausedUntil > now then return end
  local left = level.used - unitsIn(pausedUntil - level.at, level.microsecondsPerUnit)
  level.used = math.max(left, limit.size - math.max(1, limit.units))
  level.at = pausedUntil
  level.pausedUntil = nil
end

-- How long until nothing is used any more.
local function drainMs(level, limit)
  local usedMs = msFor(level.used, level.microsecondsPerUnit)
  if not level.pausedUntil then return usedMs end
  return math.max(usedMs, level.pausedUntil - level.at + msFor(math.max(0, limit.size - 1), level.microsecondsPerUnit))
end
`;

/** For a count beside open attempts. */
export const KEEP_LEVEL = `
local function keepLevelFor(limit, ms)
  local level = readLevel(limit, redis.call('GET', limit.countKey))
  if not level.isStored then return end
  redis.call('PEXPIRE', limit.countKey, lifetime(math.max(level.at + drainMs(level, limit) - now, ms)))
end
`;
