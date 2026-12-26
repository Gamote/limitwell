import { ABOVE_TIMES, TOTAL } from "../keys.js";
import { removeAllButTurn } from "../next-server.js";

/**
 * Ends the places of one piece of work.
 *
 * Keys: the places of each limit. Arguments: the place of the work, and how many units it has at each. An end that arrives
 * again finds no place, and changes nothing.
 */
export const SHORT_END = shortEnd("redis.call('DEL', places)");
/** The same where requests can wait. */
export const SHORT_END_AT_LINE = shortEnd(removeAllButTurn("places"));

function shortEnd(removeAll: string): string {
  return `
for i, places in ipairs(KEYS) do
  local units = ARGV[i + 1]
  if redis.call('ZREM', places, ARGV[1] .. ':' .. units) == 1 then
    local open = redis.call('ZSCORE', places, '${TOTAL}') - ${ABOVE_TIMES} - units
    if open > 0 then redis.call('ZADD', places, ${ABOVE_TIMES} + open, '${TOTAL}') else ${removeAll} end
  end
end
return 1
`;
}
