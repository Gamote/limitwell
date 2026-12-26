/** Changes a charge by so many units, up or down, after its real cost is known. Answers the mark for the next time. */
export const CORRECT_CHARGE = `
-- What has drained by itself can't be given back once more.
local function undrainedNow(level, mark)
  return math.min(mark.undrained, math.max(0, unitsIn(mark.drainedAt - now, level.microsecondsPerUnit)))
end

-- What would still be used if every charge had drained at the pace since it was made.
local function usedAtPace(charges, limit, microsecondsPerUnit)
  local drainedAt, units, each = now, 0, charges.form.each
  -- From the newest to the oldest: whatever came since a charge drains after it.
  for i = #charges.groups - each + 1, 1, -each do
    local ends, held = groupAt(charges, i)
    units = units + held
    local chargedAt = math.min(now, ends - limit.countsForMs)
    drainedAt = math.max(drainedAt, chargedAt + msFor(units, microsecondsPerUnit))
  end
  return unitsIn(drainedAt - now, microsecondsPerUnit)
end

local function usedAfterAdding(count, limit, units)
  local level, charges = count.level, count.charges
  if not charges or level.used > 0 then return level.used + units end
  -- Beyond the limit, so from now on it is paid back at the pace.
  if charges.total <= limit.size then return 0 end
  return usedAtPace(charges, limit, level.microsecondsPerUnit)
end

local function addUnits(count, limit, mark, units)
  local level, charges = count.level, count.charges
  local newest = charges and charges.newest or 0
  -- The charge counts no longer, or the clock went back and nobody can tell which one it was: these count from now.
  local isNew = mark.countsUntil <= now or mark.countsUntil > newest
  local ends = isNew and newest or mark.countsUntil
  local atMost = isNew and 0 or mark.atMost
  -- A level that begins now is made of everything that still counts.
  local ownBefore = charges and level.used == 0 and atMost or undrainedNow(level, mark)
  if charges then changeCharge(charges, units, ends) end
  level.used = usedAfterAdding(count, limit, units)
  return {
    drainedAt = now + msFor(level.used, level.microsecondsPerUnit),
    undrained = ownBefore + units,
    countsUntil = ends,
    atMost = atMost + units,
  }
end

local function giveBack(count, limit, mark, units)
  local level, charges = count.level, count.charges
  local counted = math.min(units, mark.atMost)
  if charges and counted > 0 and mark.countsUntil > now and mark.countsUntil <= charges.newest then
    changeCharge(charges, -counted, mark.countsUntil)
  end
  level.used = math.max(0, level.used - math.min(units, undrainedNow(level, mark)))
  return {
    -- So much less can be given back the next time, or it would come off somebody else's charge.
    drainedAt = math.max(0, mark.drainedAt - msFor(units, level.microsecondsPerUnit)),
    undrained = math.max(0, mark.undrained - units),
    countsUntil = mark.countsUntil,
    atMost = math.max(0, mark.atMost - units),
  }
end

local function correctCharge(count, limit, mark, change)
  local corrected = change > 0 and addUnits(count, limit, mark, change) or giveBack(count, limit, mark, -change)
  writeText(count, limit)
  return corrected
end
`;
