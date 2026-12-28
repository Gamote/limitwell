import { BEGIN_BLOCK, BLOCK } from "./block.js";
import { CHARGES } from "./charges.js";
import { CHANGE_COUNT, COUNT, DESCRIBE_COUNT } from "./count.js";
import { CHANGE_COUNT_TEXT } from "./count-text.js";
import { createScript } from "./create-script.js";
import { SETS, STORED_KEYS } from "./keys.js";
import { LEVEL } from "./level.js";
import { LIMITS } from "./limits.js";
import { NEXT_SERVER, TURN_AFTER_LOOK } from "./next-server.js";
import { PERIOD } from "./period.js";
import { CHANGE_PLACES, PLACES, PLACES_AND_TURN } from "./places.js";
import { TIME } from "./time.js";

const GIVE_WAY = `
  local turn = waitedMs[i] and readTurn(count.places)
  if turn then giveWay(limit, turn, count, now - waitedMs[i]) end
`;
/** Where `readLimitAnswers` looks for it. Open work tells nothing else there. */
const TAKE_TURN = `
  if turn and waitedMs[i] > 0 then answer[#answer] = takeTurn(limit, turn, count, now - waitedMs[i]) end
`;

/**
 * Says what a check would answer. Writes only what a clock that went back has moved: or whoever waits, and only looks,
 * finds the whole time again at each look. Keys and arguments: those of each limit, and in order those of `NEXT_SERVER`.
 * Answers for each what `DESCRIBE_COUNT` writes.
 */
export const INSPECT = createScript(({ overTime, places, charges, quotas, blocks, order }) => [
  TIME,
  STORED_KEYS,
  places && SETS,
  LIMITS,
  LEVEL,
  places && (order ? PLACES_AND_TURN : PLACES),
  places && CHANGE_PLACES,
  charges && CHARGES,
  overTime && CHANGE_COUNT_TEXT,
  quotas && PERIOD,
  blocks && BLOCK,
  COUNT,
  blocks && BEGIN_BLOCK,
  CHANGE_COUNT,
  DESCRIBE_COUNT,
  order && NEXT_SERVER,
  order && TURN_AFTER_LOOK,
  `
local function isTurnedBack(count)
  return count.level.isTurnedBack or count.charges and count.charges.isTurnedBack
    or count.places and count.places.backMs > 0 or count.block and count.block.isChanged
end

local answer = {}
for ${order ? "i" : "_"}, limit in ipairs(readLimits()) do
  local count = readCount(limit)
${order ? GIVE_WAY : ""}  if isTurnedBack(count) then keepCount(count, limit) end
  describeCount(answer, count, limit, waitForRoom(count, limit), false)
${order ? TAKE_TURN : ""}end
return answer
`,
]);
