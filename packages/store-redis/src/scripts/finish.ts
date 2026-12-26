import { BEGIN_BLOCK, BLOCK } from "./block.js";
import { CHARGES } from "./charges.js";
import { CORRECT_CHARGE } from "./correct-charge.js";
import { CHANGE_COUNT, COUNT } from "./count.js";
import { CHANGE_COUNT_TEXT } from "./count-text.js";
import { createScript } from "./create-script.js";
import { FIRST_ANSWER } from "./first-answer.js";
import { SETS, STORED_KEYS } from "./keys.js";
import { LEVEL } from "./level.js";
import { LIMITS } from "./limits.js";
import { KEEP_MARK, MARK, READ_MARK } from "./mark.js";
import { removeAllButTurn } from "./next-server.js";
import { CHANGE_PERIOD, CORRECT_PERIOD, PERIOD } from "./period.js";
import { CHANGE_PLACES, PLACES } from "./places.js";
import { TIME } from "./time.js";

/**
 * Ends places and corrects charges.
 *
 * Keys: where the call is remembered, and those of the limit of each part. Arguments: the name of the call there, the
 * place of the work, and for each part its limit, its cost and its mark. Answers the marks for the next correction.
 */
export const FINISH = createScript(({ overTime, rates, quotas, places, charges, blocks, line }) => [
  TIME,
  STORED_KEYS,
  places && SETS,
  LIMITS,
  overTime && LEVEL,
  places && PLACES,
  places && CHANGE_PLACES,
  charges && CHARGES,
  overTime && CHANGE_COUNT_TEXT,
  blocks && BLOCK,
  overTime && COUNT,
  blocks && places && BEGIN_BLOCK,
  overTime && CHANGE_COUNT,
  rates && MARK,
  rates && READ_MARK,
  rates && KEEP_MARK,
  rates && CORRECT_CHARGE,
  quotas && PERIOD,
  quotas && CHANGE_PERIOD,
  quotas && CORRECT_PERIOD,
  (rates || quotas) && FIRST_ANSWER,
  `
local callKey, call, place = nextKey(), nextArgument(), nextArgument()
local parts, marks = {}, {}
while argumentsRead < #ARGV do
  local part = { limit = readLimit(), cost = tonumber(nextArgument()), mark = nextArgument() }
  parts[#parts + 1] = part
  marks[#marks + 1] = part.mark
end

local function endPlace(limit)
  if redis.call('ZREM', limit.placesKey, placeMember(place, limit.units)) == 0 then return false end
  local openUnits = readTotal(limit.placesKey) - limit.units
  if openUnits > 0 then writeTotal(limit.placesKey, openUnits) else ${line ? removeAllButTurn("limit.placesKey") : "redis.call('DEL', limit.placesKey)"} end
  return true
end

local function fail(limit, units)
  local count = readCount(limit)
  keepCount(count, limit)
  charge(count, limit, units)
  -- The failure after which no other attempt fits begins a block.
  if limit.blockKey and blockedForMs(count) == 0 and usedUnits(count) + 1 - limit.size > ROUNDING then
    beginBlock(count, limit)
  end
end

-- Answers the numbers of the new mark.
local function correct(limit, mark, cost)
  if limit.periodKey then return correctPeriod(limit, readPeriodMark(mark), cost - limit.units) end
  local count = readCount(limit, true)
  keepCount(count, limit)
  return packMark(correctCharge(count, limit, readMark(mark), cost - limit.units))
end

-- Places go first. A full Redis refuses only a script that hasn't taken anything away before it writes.
local isCorrection = false
for _, part in ipairs(parts) do
  if part.limit.placesKey then part.hasEnded = endPlace(part.limit)
  else
    part.isCorrection = part.cost ~= part.limit.units
    isCorrection = isCorrection or part.isCorrection
  end
end

local first = isCorrection and firstAnswer(callKey, call)
local kept = {}
for i, part in ipairs(parts) do
  if part.hasEnded and part.limit.countKey and part.cost > 0 then fail(part.limit, part.cost) end
  kept[i] = part.isCorrection and (first and first[i] or correct(part.limit, part.mark, part.cost))
  if kept[i] then
    marks[i] = part.limit.periodKey and writePeriodMark(kept[i]) or writeMark(unpackMark(kept[i]))
  end
end
if isCorrection and not first then keepAnswer(callKey, call, kept) end
return marks
`,
]);
