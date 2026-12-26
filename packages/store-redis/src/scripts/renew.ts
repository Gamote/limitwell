import { SETS, STORED_KEYS } from "./keys.js";
import { KEEP_LEVEL, LEVEL } from "./level.js";
import { LIMITS } from "./limits.js";
import { CHANGE_PLACES, OPEN_PLACE, PLACES } from "./places.js";
import { TIME } from "./time.js";

/**
 * Lets places live on.
 *
 * Keys: those of the limit of each place. Arguments: how long places last from now on, and for each its limit, its name
 * and whether to put it back when it is gone. Answers which of them were gone, counted from 1.
 */
export const RENEW = /* @__PURE__ */ [
  TIME,
  STORED_KEYS,
  SETS,
  LIMITS,
  LEVEL,
  KEEP_LEVEL,
  PLACES,
  CHANGE_PLACES,
  OPEN_PLACE,
  `
local function findTurnedPlaces(limit)
  local places = findPlaces(limit)
  turnBackPlaces(limit, places)
  return places
end

-- Those that are there go first, and each begins with a write that needs no room. So a full Redis lets them live on:
-- it refuses a script only at its first write.
local lastsMs, position, gone, lost = tonumber(nextArgument()), 0, {}, {}
while argumentsRead < #ARGV do
  position = position + 1
  local limit, place, putBack = readLimit(), nextArgument(), nextArgument() == '1'
  local member = placeMember(place, limit.units)
  if redis.call('ZSCORE', limit.placesKey, member) then
    local places = findTurnedPlaces(limit)
    keepPlacesUntil(limit, places, now + lastsMs)
    writePlace(limit, places, member, now + lastsMs)
  else
    gone[#gone + 1] = position
    if putBack then lost[#lost + 1] = { limit = limit, place = place } end
  end
end
for _, one in ipairs(lost) do openPlace(one.limit, findTurnedPlaces(one.limit), one.place, lastsMs) end
return gone
`,
].join("");
