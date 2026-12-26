import { BLOCK } from "./block.js";
import { CHARGES } from "./charges.js";
import { COUNT, DESCRIBE_COUNT } from "./count.js";
import { createScript } from "./create-script.js";
import { SETS } from "./keys.js";
import { LEVEL } from "./level.js";
import { LIMITS } from "./limits.js";
import { NEXT_SERVER, TURN_AFTER_LOOK } from "./next-server.js";
import { PERIOD } from "./period.js";
import { PLACES, PLACES_AND_TURN } from "./places.js";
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
 * Says what a check would answer. Keys and arguments: those of each limit, and in order those of `NEXT_SERVER`.
 * Answers for each what `DESCRIBE_COUNT` writes.
 */
export const INSPECT = createScript(({ places, charges, quotas, blocks, order }) => [
  TIME,
  places && SETS,
  LIMITS,
  LEVEL,
  places && (order ? PLACES_AND_TURN : PLACES),
  charges && CHARGES,
  quotas && PERIOD,
  blocks && BLOCK,
  COUNT,
  DESCRIBE_COUNT,
  order && NEXT_SERVER,
  order && TURN_AFTER_LOOK,
  `
local answer = {}
for ${order ? "i" : "_"}, limit in ipairs(readLimits()) do
  local count = readCount(limit)
${order ? GIVE_WAY : ""}  describeCount(answer, count, limit, waitForRoom(count, limit), false)
${order ? TAKE_TURN : ""}end
return answer
`,
]);
