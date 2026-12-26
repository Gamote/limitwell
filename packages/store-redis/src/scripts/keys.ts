/** Redis works out the end of a key from a clock reading of its own, which can be a little older than ours. */
export const LONGER_MS = 1000;

/**
 * What is stored, for one caller at one limit. None of it outlives what it counts by more than a second or so, but for
 * a period, which is kept an hour longer.
 *
 * - Under the key of the limit itself: what is used of a rate or by failures, as `count-text.ts` describes it.
 * - `places`: a sorted set with a member "process.check:units" for each open place. Its score is the time at which
 *   the place ends unless it is renewed.
 * - `period`: a text, "endsAt used since", for a quota.
 * - `block`: a text, "endsAt times forgetAt at", for a caller who is kept out, or was a short while ago.
 *
 * `places` has two members more, so that a check never reads them all. The score of one holds the sum of all units, and that
 * of the other the time at which a place was last begun or renewed. While somebody waits there is a third one, which says
 * whose turn it is, as `next-server.ts` describes it.
 */
export const STORED_KEYS = `
local LONGER_MS = ${LONGER_MS}
-- More than Redis can add to the time of today is an error.
local LONGEST_MS = 1e15

local function lifetime(ms)
  return math.min(math.ceil(ms) + LONGER_MS, LONGEST_MS)
end
`;

/** The member whose score holds the sum of all units. */
export const TOTAL = "#";
/** The member whose score holds what the clock said when a place was last begun or renewed. */
export const WRITTEN = "@";
/** Added to either, so that its score lies above every time. Sums stay exact up to 8 million billion. */
export const ABOVE_TIMES = "1e15";

/** Reads and writes the set of places. */
export const SETS = `
local TOTAL = '${TOTAL}'
local ABOVE_TIMES = ${ABOVE_TIMES}
local BELOW_TOTAL = '(${ABOVE_TIMES}'

local function readTotal(key)
  local score = redis.call('ZSCORE', key, TOTAL)
  return score and score - ABOVE_TIMES
end

local function writeTotal(key, units)
  redis.call('ZADD', key, ABOVE_TIMES + units, TOTAL)
end

local function readUnits(member)
  return tonumber(string.match(member, ':(%d+)$'))
end
`;
