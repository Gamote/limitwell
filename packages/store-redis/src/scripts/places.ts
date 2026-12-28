import { WRITTEN } from "./keys.js";
import { removeAllButTurn } from "./next-server.js";

const FIND_TURN_ALONE = `    elseif score < 0 then places.turn = { top[i], score }
`;
const TAKE_TURN_OUT = `  if found[1] and tonumber(found[2]) < 0 then
    places.turn = { found[1], tonumber(found[2]) }
    for _ = 1, 2 do table.remove(found, 1) end
  end
`;

/** Work that is open. A place that nobody has renewed in time has ended, and stays there until somebody asks. */
export const PLACES = /* @__PURE__ */ writePlaces(false);
/** The same where requests can wait: `places.turn` is what stands there about whose turn it is, before all places. */
export const PLACES_AND_TURN = /* @__PURE__ */ writePlaces(true);

function writePlaces(isWithTurn: boolean): string {
  return `
local WRITTEN = '${WRITTEN}'

local function placeMember(place, units) return string.format('%s:%.0f', place, units) end

-- What is known without reading each place: how many units are open, when the last one ends, and how far the clock
-- has gone back since. Then every place ends so much earlier than it says.
local function findPlaces(limit)
  local places = { openUnits = 0, last = 0, backMs = 0, ended = {} }
  local top = redis.call('ZREVRANGEBYSCORE', limit.placesKey, '+inf', '-inf', 'WITHSCORES', 'LIMIT', 0, 3)
  for i = 1, #top, 2 do
    local score = tonumber(top[i + 1])
    if top[i] == TOTAL then places.openUnits = score - ABOVE_TIMES
    elseif top[i] == WRITTEN then places.backMs = math.max(0, score - ABOVE_TIMES - now)
${isWithTurn ? FIND_TURN_ALONE : ""}    else places.last = score end
  end
  places.last = places.last - places.backMs
  return places
end

local function readPlaces(limit)
  local places = findPlaces(limit)
  if places.openUnits == 0 then return places end
  local found = redis.call('ZRANGEBYSCORE', limit.placesKey, '-inf', now + places.backMs, 'WITHSCORES')
${isWithTurn ? TAKE_TURN_OUT : ""}  for i = 1, #found, 2 do
    local units = readUnits(found[i])
    places.openUnits = places.openUnits - units
    places.ended[#places.ended + 1] = { units = units, at = tonumber(found[i + 1]) - places.backMs }
  end
  return places
end

-- How long open attempts matter: one whose end nobody told is a failure from the time its place ended.
local function placesMatterMs(limit, places)
  if places.last == 0 then return 0 end
  local failureMs = math.max(limit.countsForMs + limit.groupMs, msFor(limit.size, limit.microsecondsPerUnit))
  return places.last - now + failureMs
end
`;
}

/** Changes what `PLACES` has read. All from 0 on is a place, and below it stands whose turn it is. */
export const CHANGE_PLACES = `
-- Answers whether that place was there already.
local function writePlace(limit, places, member, ends)
  local written = ABOVE_TIMES + math.floor(now)
  return redis.call('ZADD', limit.placesKey, ABOVE_TIMES + places.openUnits, TOTAL, written, WRITTEN, ends, member) == 0
end

-- The clock went back: every place lasts as long as it did.
local function turnBackPlaces(limit, places)
  if places.backMs == 0 then return end
  redis.call('PEXPIRE', limit.placesKey, lifetime(placesMatterMs(limit, places)))
  local found = redis.call('ZRANGEBYSCORE', limit.placesKey, 0, BELOW_TOTAL, 'WITHSCORES')
  for i = 1, #found, 2 do writePlace(limit, places, found[i], tonumber(found[i + 1]) - places.backMs) end
  places.backMs = 0
end

-- Writes what reading has found out.
local function keepPlaces(limit, places)
  if #places.ended > 0 then
    redis.call('ZREMRANGEBYSCORE', limit.placesKey, 0, now + places.backMs)
    if places.openUnits <= 0 then
      ${removeAllButTurn("limit.placesKey")}
      places.last = 0
      return
    end
    writeTotal(limit.placesKey, places.openUnits)
  end
  turnBackPlaces(limit, places)
end
`;

/** Taking a place, and letting it live on. Places have to be turned back before. */
export const OPEN_PLACE = `
-- What is used is needed for as long as open attempts matter, since they are counted beside it.
local function keepPlacesUntil(limit, places, ends)
  places.last = math.max(places.last, ends)
  local matterMs = placesMatterMs(limit, places)
  redis.call('PEXPIRE', limit.placesKey, lifetime(matterMs))
  if limit.countKey and limit.countsForMs == 0 then keepLevelFor(limit, matterMs) end
end

local function openPlace(limit, places, place, lastsMs)
  if limit.units == 0 then return end
  places.openUnits = places.openUnits + limit.units
  -- A renewal has put it back before its check arrived.
  if writePlace(limit, places, placeMember(place, limit.units), now + lastsMs) then
    places.openUnits = places.openUnits - limit.units
    writeTotal(limit.placesKey, places.openUnits)
  end
  keepPlacesUntil(limit, places, now + lastsMs)
end
`;
