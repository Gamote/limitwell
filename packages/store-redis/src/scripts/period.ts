/** What a quota has counted, until its period of the calendar ends. */
export const PERIOD = `
-- A count that began so much later than now, in a period that is still to come, is from a moment when the clock was
-- wrong. And a count is kept for so long after its end, in case the clock is set back over it.
local CLOCK_WAS_WRONG_MS = 3600000

-- The end of the period that the clock is in, of those that the process has worked out.
local function periodEnd(limit)
  for i = 2, #limit.periods do
    if limit.periods[i] > now then return limit.periods[i - 1] <= now and limit.periods[i] or nil end
  end
end

local function isFromWrongClock(limit, period)
  if period.since <= now + CLOCK_WAS_WRONG_MS then return false end
  local endsAt = periodEnd(limit)
  return not endsAt or period.endsAt > endsAt
end

-- A count goes on to its own end, and then the next one begins. Nothing when the clock is in no period.
local function findPeriod(limit)
  local text = redis.call('GET', limit.periodKey)
  if text then
    local endsAt, used, since = string.match(text, '^(%S+) (%S+) (%S+)$')
    local period = { endsAt = tonumber(endsAt), used = tonumber(used), since = tonumber(since) }
    if period.endsAt > now and not isFromWrongClock(limit, period) then
      -- The clock went back: the count goes on from now, so that what is charged from now on is found in it.
      period.since = math.min(period.since, now)
      return period
    end
  end
  local endsAt = periodEnd(limit)
  return endsAt and { endsAt = endsAt, used = 0, since = now }
end

local function readPeriod(limit)
  local period = findPeriod(limit)
  if period then return period end
  error('The clocks of this process and of Redis are too far apart to say which period it is', 0)
end

local function periodEndMs(period) return period.used > 0 and period.endsAt - now or 0 end

-- A list: until when a charge counts, when it was made, and the most that can be given back of it.
local function writePeriodMark(mark) return string.format('%.17g:%.17g:%.17g', mark[1], mark[2], mark[3]) end
`;

/** Changes what `PERIOD` has read. */
export const CHANGE_PERIOD = `
local function writePeriod(period, limit)
  if period.used <= 0 then redis.call('DEL', limit.periodKey) return end
  local text = string.format('%.17g %.17g %.17g', period.endsAt, period.used, period.since)
  redis.call('SET', limit.periodKey, text, 'PX', lifetime(period.endsAt - now + CLOCK_WAS_WRONG_MS))
end
`;

/** Changes a charge by so many units, up or down, after its real cost is known. Answers the mark for the next time. */
export const CORRECT_PERIOD = `
local function readPeriodMark(text)
  local endsAt, chargedAt, atMost = string.match(text, '^([^:]*):([^:]*):([^:]*)$')
  return { tonumber(endsAt) or 0, tonumber(chargedAt) or 0, tonumber(atMost) or 0 }
end

local function correctPeriod(limit, mark, change)
  local endsAt, chargedAt, atMost = mark[1], mark[2], mark[3]
  local period = findPeriod(limit)
  if not period or period.endsAt ~= endsAt then return mark end
  -- After a reset the count is a new one, without this charge.
  local holdsCharge = period.since <= chargedAt
  if change < 0 and not holdsCharge then return mark end
  if change < 0 then change = -math.min(-change, atMost, period.used) end
  period.used = period.used + change
  writePeriod(period, limit)
  if holdsCharge then return { endsAt, chargedAt, atMost + change } end
  return { endsAt, now, change }
end
`;
