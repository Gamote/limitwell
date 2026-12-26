import { BEGIN_BLOCK, BLOCK } from "./block.js";
import { CHARGES } from "./charges.js";
import { CHANGE_COUNT, COUNT, DESCRIBE_COUNT } from "./count.js";
import { CHANGE_COUNT_TEXT } from "./count-text.js";
import { createScript } from "./create-script.js";
import { FIRST_ANSWER } from "./first-answer.js";
import { SETS, STORED_KEYS } from "./keys.js";
import { KEEP_LEVEL, LEVEL } from "./level.js";
import { LIMITS } from "./limits.js";
import { MARK } from "./mark.js";
import { NEXT_SERVER, TURN_AFTER_CHECK } from "./next-server.js";
import { CHANGE_PERIOD, PERIOD } from "./period.js";
import { CHANGE_PLACES, OPEN_PLACE, PLACES, PLACES_AND_TURN } from "./places.js";
import { TIME } from "./time.js";

/** What a call was answered the first time holds, also when somebody else has waited longer by now. */
const GIVE_WAY = `
  turns[i] = waitedMs[i] and readTurn(counts[i].places)
  if turns[i] and not first then giveWay(limit, turns[i], counts[i], now - waitedMs[i]) end
`;
/** In any case, since `keepCount` can have taken it away with places that are over. */
const WRITE_TURN = `
  if turns[i] then
    if not first then passTurn(turns[i], admitted, waits[i] == 0) end
    writeTurn(limit, turns[i], count)
  end
`;

/**
 * Before anything is written. What a call took before is told at once, since its deadline may be over: nobody would ask
 * again, or give it back.
 */
const LEAVE_TO_ORDER = `
for _, count in ipairs(first and {} or counts) do
  if count.places and count.places.turn then return false end
end
`;

/**
 * Decides all limits of one request together.
 *
 * Keys: where the call is remembered, those of each limit, and one to delete, if there is one. Arguments: the name of
 * the call there, the place of its work, how long that lasts, and each limit. In order also those of `NEXT_SERVER`.
 * Answers whether the request is admitted, and then for each limit what `DESCRIBE_COUNT` writes. Out of order it answers
 * nothing, and has written nothing, when somebody waits.
 */
export const CHECK = createScript(({ overTime, places, charges, quotas, blocks, order, line }) => [
  TIME,
  STORED_KEYS,
  places && SETS,
  LIMITS,
  LEVEL,
  places && KEEP_LEVEL,
  places && (order || line ? PLACES_AND_TURN : PLACES),
  places && CHANGE_PLACES,
  places && OPEN_PLACE,
  charges && CHARGES,
  overTime && CHANGE_COUNT_TEXT,
  quotas && PERIOD,
  quotas && CHANGE_PERIOD,
  blocks && BLOCK,
  COUNT,
  blocks && BEGIN_BLOCK,
  CHANGE_COUNT,
  (overTime || places) && MARK,
  DESCRIBE_COUNT,
  FIRST_ANSWER,
  order && NEXT_SERVER,
  order && TURN_AFTER_CHECK,
  `
local callKey, call, place, placeLastsMs = nextKey(), nextArgument(), nextArgument(), tonumber(nextArgument())
local limits, counts, waits = readLimits(), {}, {}
${order ? "local turns = {}\n" : ""}local first = firstAnswer(callKey, call)
local admitted, allHaveRoom = true, true
for i, limit in ipairs(limits) do
  counts[i] = readCount(limit)
${order ? GIVE_WAY : ""}  waits[i] = waitForRoom(counts[i], limit)
  if waits[i] ~= 0 then
    allHaveRoom = false
    if limit.enforced then admitted = false end
  end
end
${line ? LEAVE_TO_ORDER : ""}if first then admitted = true end

-- What was kept of a charge is when its period ends, for a quota, and else how long its count took to drain.
local function markCharge(limit, at, kept)
  if limit.periodKey then return writePeriodMark({ kept, at, limit.units }) end
  return writeMark(newMark(limit, at, kept))
end

local answer = { admitted and 1 or 0 }
-- When it was decided, and what is kept of the charge at each limit, or NOT_CHARGED.
local NOT_CHARGED = -1
local kept = { now }
for i, limit in ipairs(limits) do
  local count, mark = counts[i], nil
  keepCount(count, limit)
${order ? WRITE_TURN : ""}  if first then
    if first[i + 1] ~= NOT_CHARGED then
      mark = markCharge(limit, first[1], first[i + 1])
      waits[i] = 0
    end
  elseif admitted and (limit.enforced or allHaveRoom) then
    if limit.placesKey then
      openPlace(limit, count.places, place, placeLastsMs)
      count.openUnits = count.places.openUnits
    else charge(count, limit, limit.units) end
    kept[i + 1] = count.period and count.period.endsAt or drainMs(count.level, limit)
    mark = markCharge(limit, now, kept[i + 1])
  elseif limit.blockKey and beginsBlock(count, waits[i]) then
    beginBlock(count, limit)
    waits[i] = waitForRoom(count, limit)
  end
  kept[i + 1] = kept[i + 1] or NOT_CHARGED
  describeCount(answer, count, limit, waits[i], mark ~= nil, mark)
end
if admitted and not first then keepAnswer(callKey, call, kept) end
-- Last, since a full Redis takes every write that comes after one that needs no room. A replica deletes nothing.
if KEYS[keysRead + 1] then redis.pcall('DEL', KEYS[keysRead + 1]) end
return answer
`,
]);
