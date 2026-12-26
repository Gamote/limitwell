import { BLOCK } from "./block.js";
import { CHARGES } from "./charges.js";
import { COUNT } from "./count.js";
import { createScript } from "./create-script.js";
import { FIRST_ANSWER } from "./first-answer.js";
import { SETS, STORED_KEYS } from "./keys.js";
import { LEVEL } from "./level.js";
import { LIMITS } from "./limits.js";
import { PERIOD } from "./period.js";
import { CHANGE_PLACES, PLACES } from "./places.js";
import { TIME } from "./time.js";

/**
 * Forgets what is used, and leaves open work alone. Answers 1 when there was something.
 *
 * Keys: where the call is remembered, and those of each limit. Arguments: the name of the call there, and each limit.
 */
export const RESET = createScript(({ overTime, quotas, places, charges, blocks }) => [
  TIME,
  STORED_KEYS,
  places && SETS,
  LIMITS,
  LEVEL,
  places && PLACES,
  places && CHANGE_PLACES,
  charges && CHARGES,
  quotas && PERIOD,
  blocks && BLOCK,
  COUNT,
  FIRST_ANSWER,
  `
local callKey, call = nextKey(), nextArgument()
local first = firstAnswer(callKey, call)
if first then return first[1] end
local limits, counts, found = readLimits(), {}, 0
for i, limit in ipairs(limits) do
  local count = readCount(limit)
  if usedUnits(count) > 0 or count.level.pausedUntil or count.block then found = 1 end
  counts[i] = count
end
for i, limit in ipairs(limits) do
  if counts[i].places then keepPlaces(limit, counts[i].places) end
  if limit.countKey then redis.call('DEL', limit.countKey) end
  if limit.periodKey then redis.call('DEL', limit.periodKey) end
  if limit.blockKey then redis.call('DEL', limit.blockKey) end
end
`,
  // A full Redis lets a script store something only after it has taken something away. With open work alone nothing is
  // taken away, and a second time changes nothing either.
  (overTime || quotas) && "keepAnswer(callKey, call, { found })\n",
  "return found\n",
]);
