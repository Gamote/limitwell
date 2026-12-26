import { ABOVE_TIMES, LONGER_MS, TOTAL, WRITTEN } from "../keys.js";
import type { ShortKind } from "./limit-lines.js";

/** Open work. Its places are stored as `openPlace` does, also one that a renewal has put back before its check arrived. */
export const OPEN_WORK: ShortKind = {
  order: 0,
  values: ({ size }) => [size],
  write: (n, [places], [size]) => ({
    // A clock that went back, or a place that is over because nobody ended its work.
    read: `
local size${n}, open${n}, last${n} = tonumber(${size}), 0, 0
local top${n} = redis.call('ZREVRANGEBYSCORE', ${places}, '+inf', '-inf', 'WITHSCORES', 'LIMIT', 0, 3)
if top${n}[1] then
  if top${n}[2] - ${ABOVE_TIMES} > now then return false end
  if redis.call('ZRANGEBYSCORE', ${places}, '-inf', now, 'LIMIT', 0, 1)[1] then return false end
  open${n}, last${n} = top${n}[4] - ${ABOVE_TIMES}, tonumber(top${n}[6])
end`,
    hasRoom: `open${n} < size${n}`,
    refuse: "",
    charge: `
open${n} = open${n} + 1
if redis.call('ZADD', ${places}, ${ABOVE_TIMES} + open${n}, '${TOTAL}', ${ABOVE_TIMES} + math.floor(now), '${WRITTEN}', now + lastsMs, place) == 0 then
  open${n} = open${n} - 1
  redis.call('ZADD', ${places}, ${ABOVE_TIMES} + open${n}, '${TOTAL}')
end
redis.call('PEXPIRE', ${places}, math.ceil(math.max(last${n} - now, lastsMs)) + ${LONGER_MS})`,
    kept: "0",
    refusal: [left(n)],
    admission: [left(n)],
  }),
};

function left(n: number): string {
  return `math.max(0, size${n} - open${n})`;
}
