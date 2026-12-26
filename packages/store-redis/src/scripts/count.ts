/** Sums of fractions are a little off, so a difference below this is none. */
export const ROUNDING = 1e-9;

/** What is counted for one caller at one limit, as a request finds it now. Reading writes nothing. */
export const COUNT = `
local ROUNDING = ${ROUNDING}
local NEVER = 'NEVER'
local UNKNOWN = ''

-- Work whose end nobody told is a failure from the time its place ended.
local function addEndedPlaces(level, limit, ended)
  if ended[1] and not level.isStored then level.at = math.min(now, ended[1].at) end
  for _, place in ipairs(ended) do
    drainUntil(level, limit, place.at)
    level.used = level.used + place.units
    level.microsecondsPerUnit = limit.microsecondsPerUnit
    level.isChanged = true
  end
end

local function readCount(limit, isCorrection)
  local places = limit.placesKey and readPlaces(limit)
  local ended = limit.countKey and places and places.ended or {}
  local text = limit.countKey and redis.call('GET', limit.countKey)
  local charges = limit.countsForMs > 0 and readCharges(limit, text, ended)
  local level = readLevel(limit, text)
  turnBack(level)
  -- A correction leaves a pause that is over to the next request, as if it had come during the pause.
  if not isCorrection then endPause(level, limit) end
  if not charges then addEndedPlaces(level, limit, ended) end
  drainUntil(level, limit, now)
  return {
    isStored = text,
    level = level,
    charges = charges,
    places = places,
    openUnits = places and places.openUnits or 0,
    period = limit.periodKey and readPeriod(limit),
    block = limit.blockKey and readBlock(limit),
  }
end

-- What is used, without the places that are open.
local function usedUnits(count)
  if count.period then return count.period.used end
  return math.max(count.level.used, count.charges and count.charges.total or 0)
end

-- How long until nothing is used any more.
local function endMs(count, limit)
  if count.period then return periodEndMs(count.period) end
  return math.max(drainMs(count.level, limit), count.charges and count.charges.last - now or 0)
end

-- 0 when there is room, and UNKNOWN when only open places are in the way.
local function waitForRoom(count, limit)
  if limit.units > limit.size then return NEVER end
  local over = usedUnits(count) + limit.units - limit.size
  local level, charges = count.level, count.charges
  local blockedMs = count.block and blockedForMs(count) or 0
  if not level.pausedUntil and blockedMs == 0 then
    if over + count.openUnits <= ROUNDING then return 0 end
    if over <= ROUNDING then return UNKNOWN end
  end
  local wait = math.max(
    msFor(level.used + limit.units - limit.size, level.microsecondsPerUnit),
    (level.pausedUntil or now) - now,
    blockedMs,
    count.period and periodEndMs(count.period) or 0,
    charges and waitForChargesMs(charges, charges.total + limit.units - limit.size) or 0
  )
  return math.ceil(wait)
end
`;

/** What a script answers about one limit. `readLimitAnswers` reads it. */
export const DESCRIBE_COUNT = `
local function describeCount(answer, count, limit, waitMs, isCharged, mark)
  local level, charges = count.level, count.charges
  local left = math.floor(limit.size - usedUnits(count) - count.openUnits + ROUNDING)
  local blockedMs = count.block and blockedForMs(count) or 0
  local hasRoom = waitMs == 0
  local n = #answer
  answer[n + 1] = hasRoom and 1 or 0
  answer[n + 2] = isCharged and 1 or 0
  answer[n + 3] = (level.pausedUntil or blockedMs > 0) and 0 or math.max(0, left)
  answer[n + 4] = type(waitMs) == 'number' and string.format('%.0f', waitMs) or waitMs
  answer[n + 5] = string.format('%.0f', math.ceil(math.max(endMs(count, limit), blockedMs)))
  answer[n + 6] = mark or ''
  answer[n + 7] = charges and limit.tellFrees and not hasRoom and describeFrees(charges) or ''
end
`;

/** Changes what `COUNT` has read. */
export const CHANGE_COUNT = `
-- Open attempts matter for longer than what drains, and beside charges they don't.
local function writeUsed(count, limit)
  writeText(count, limit, count.places and not count.charges and placesMatterMs(limit, count.places))
end

-- Writes what reading has found out: what is over, and what a clock that went back has moved.
local function keepCount(count, limit)
  if count.places then keepPlaces(limit, count.places) end
  if count.level.isChanged or count.charges and count.charges.isChanged then writeUsed(count, limit) end
  if count.block and count.block.isChanged then writeBlock(count.block, limit) end
end

-- Counts units that are used from now on: a request that passes, or a failure.
local function charge(count, limit, units)
  if count.period then
    count.period.used = count.period.used + units
    return writePeriod(count.period, limit)
  end
  local level, charges = count.level, count.charges
  if charges and units > 0 then changeCharge(charges, units, charges.newest) end
  -- Beside charges that count exactly there is a level only while something is paid back.
  if not charges or level.used > 0 then
    level.used = level.used + units
    level.microsecondsPerUnit = limit.microsecondsPerUnit
  end
  writeUsed(count, limit)
end
`;
