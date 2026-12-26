import { CHARGES } from "./charges.js";
import { CHANGE_COUNT_TEXT } from "./count-text.js";
import { FIRST_ANSWER } from "./first-answer.js";
import { STORED_KEYS } from "./keys.js";
import { LEVEL } from "./level.js";
import { LIMITS } from "./limits.js";
import { TIME } from "./time.js";

/**
 * Lets nothing pass for a while, and never shortens a pause.
 *
 * Keys: where the call is remembered, and the count of a rate. Arguments: the name of the call there, how long, and the
 * limit.
 */
export const PAUSE = /* @__PURE__ */ [
  TIME,
  STORED_KEYS,
  LIMITS,
  LEVEL,
  CHARGES,
  CHANGE_COUNT_TEXT,
  FIRST_ANSWER,
  `
local callKey, call = nextKey(), nextArgument()
if firstAnswer(callKey, call) then return end
local ms, limit = tonumber(nextArgument()), readLimit()
local text = redis.call('GET', limit.countKey)
local level = readLevel(limit, text)
turnBack(level)
endPause(level, limit)
drainUntil(level, limit, now)
level.pausedUntil = math.max(level.pausedUntil or 0, now + ms)
writeText({ level = level, charges = limit.countsForMs > 0 and readCharges(limit, text, {}) }, limit)
keepAnswer(callKey, call, { 1 })
`,
].join("");
