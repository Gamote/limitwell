import { ROUNDING } from "../count.js";
import { LEVEL_ALONE } from "../count-text.js";
import { LONGER_MS } from "../keys.js";
import type { ShortKind } from "./limit-lines.js";

/** A rate at a pace, stored as `LEVEL_ALONE`. */
export const PACE: ShortKind = {
  order: LEVEL_ALONE,
  values: ({ size, microsecondsPerUnit }) => [size, microsecondsPerUnit],
  write: (n, [count], [size, pace]) => ({
    // A caller who is paused, or a pace that has changed, or a clock that went back.
    read: `
local size${n}, pace${n}, used${n} = tonumber(${size}), tonumber(${pace}), 0
local text${n} = redis.call('GET', ${count})
if text${n} then
  local form, used, at, pace = struct.unpack('>Bddd', text${n})
  if form ~= ${LEVEL_ALONE} or pace ~= pace${n} or at > now then return false end
  used${n} = math.max(0, used - (now - at) * 1000 / pace${n})
end
local over${n} = used${n} + 1 - size${n}`,
    hasRoom: `over${n} <= ${ROUNDING}`,
    // Above 2^53 a client can't read a whole number to the last digit, and above 2^63 Redis can't answer it.
    refuse: `
local wait${n} = over${n} > ${ROUNDING} and math.ceil(over${n} * pace${n} / 1000) or 0
if wait${n} > 9e15 then return false end`,
    charge: `
used${n} = used${n} + 1
redis.call('SET', ${count}, struct.pack('>Bddd', ${LEVEL_ALONE}, used${n}, now, pace${n}), 'PX', math.ceil(used${n} * pace${n} / 1000) + ${LONGER_MS})`,
    kept: `used${n} * pace${n} / 1000`,
    refusal: [left(n), `wait${n}`, `math.ceil(used${n} * pace${n} / 1000)`],
    // In nanoseconds, since a script answers whole numbers and a correction has to know it better than in milliseconds.
    admission: [left(n), `math.ceil(used${n} * pace${n} * 1000)`],
  }),
};

function left(n: number): string {
  return `math.max(0, math.floor(size${n} - used${n} + ${ROUNDING}))`;
}
