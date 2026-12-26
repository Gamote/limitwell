import { endStep, readForm } from "../count-text.js";
import { LONGER_MS } from "../keys.js";
import type { LimitLines, ShortKind } from "./limit-lines.js";

/** So many groups that are over stay until the next request that is let in. To write costs as much as to read a few more. */
const MOST_OVER = 8;

/** A rate that counts exactly, stored in this packed form. Its widths stand in the text, where they cost nothing. */
export function exactKind(form: number): ShortKind {
  const { isOneByOne } = readForm(form);
  return {
    order: form,
    values: ({ size, countsForMs, groupMs }) =>
      isOneByOne ? [size, countsForMs] : [size, countsForMs, groupMs],
    write: (n, [count = ""], [size = "", countsForMs = "", groupMs = ""]) =>
      isOneByOne
        ? writeOneByOne(form, n, count, size, countsForMs)
        : writeInGroups(form, n, count, size, countsForMs, groupMs),
  };
}

/** Every request by itself. */
function writeOneByOne(
  form: number,
  n: number,
  count: string,
  size: string,
  countsForMs: string,
): LimitLines {
  const { head, group, each, wrapsAt, firstAt } = readForm(form);
  return {
    // Another form is there for a caller who is paused or has to pay something back, and a clock can go back.
    read: `
local size${n}, total${n}, last${n}, from${n} = tonumber(${size}), 0, 0, ${firstAt}
local ends${n} = math.ceil(now + ${countsForMs})
local text${n} = redis.call('GET', ${count})
if text${n} then
  local form, last = struct.unpack('>B${head}', text${n})
  if form ~= ${form} or last > ends${n} then return false end
  last${n} = last
  if last <= now then from${n} = #text${n} + 1 else
    while last - (last - struct.unpack('>${group}', text${n}, from${n})) % ${wrapsAt} <= now do from${n} = from${n} + ${each} end
  end
  total${n} = (#text${n} - from${n} + 1) / ${each}
end`,
    hasRoom: `total${n} < size${n}`,
    refuse: `
local wait${n} = 0
if total${n} >= size${n} then
  local ends = struct.unpack('>${group}', text${n}, from${n} + (total${n} - size${n}) * ${each})
  wait${n} = math.ceil(last${n} - (last${n} - ends) % ${wrapsAt} - now)
end`,
    charge: `
total${n}, last${n} = total${n} + 1, ends${n}
local new${n} = struct.pack('>B${head}', ${form}, ends${n}) .. (text${n} and string.sub(text${n}, from${n}) or '') .. struct.pack('>${group}', ends${n} % ${wrapsAt})
${keep(n, count, firstAt, `ends${n}`)}`,
    ...answers(n, `last${n}`),
  };
}

/** Requests that come close together are one group. */
function writeInGroups(
  form: number,
  n: number,
  count: string,
  size: string,
  countsForMs: string,
  groupMs: string,
): LimitLines {
  const { head, group, each, wrapsAt, firstAt } = readForm(form);
  return {
    read: `
local size${n}, step${n}, total${n}, last${n}, from${n} = tonumber(${size}), tonumber(${groupMs}), 0, 0, ${firstAt}
local ends${n} = ${endStep("now", countsForMs, `step${n}`)}
local text${n} = redis.call('GET', ${count})
if text${n} then
  local form, last, total = struct.unpack('>B${head}', text${n})
  if form ~= ${form} or last > ends${n} then return false end
  if last * step${n} <= now then total, from${n} = 0, #text${n} + 1 else
    local ends, units = struct.unpack('>${group}', text${n}, from${n})
    while (last - (last - ends) % ${wrapsAt}) * step${n} <= now do
      total, from${n} = total - units, from${n} + ${each}
      ends, units = struct.unpack('>${group}', text${n}, from${n})
    end
  end
  total${n}, last${n} = total, last
end`,
    hasRoom: `total${n} < size${n}`,
    // A caller who is refused again and again would have all that is over read each time.
    refuse: `
if from${n} > ${firstAt + MOST_OVER * each} and total${n} > 0 then
  redis.pcall('SET', ${count}, struct.pack('>B${head}', ${form}, last${n}, total${n}) .. string.sub(text${n}, from${n}), 'KEEPTTL')
end
local wait${n} = 0
if total${n} >= size${n} then
  local units, at = total${n} + 1 - size${n}, from${n}
  while units > 0 do
    local ends, held = struct.unpack('>${group}', text${n}, at)
    units, at = units - held, at + ${each}
    wait${n} = math.ceil((last${n} - (last${n} - ends) % ${wrapsAt}) * step${n} - now)
  end
end`,
    charge: `
local units${n}, kept${n} = 1, ''
if last${n} == ends${n} then
  local _, held = struct.unpack('>${group}', text${n}, #text${n} - ${each - 1})
  units${n}, kept${n} = held + 1, string.sub(text${n}, from${n}, -${each + 1})
elseif text${n} then kept${n} = string.sub(text${n}, from${n}) end
total${n}, last${n} = total${n} + 1, ends${n}
local new${n} = struct.pack('>B${head}', ${form}, ends${n}, total${n}) .. kept${n} .. struct.pack('>${group}', ends${n} % ${wrapsAt}, units${n})
${keep(n, count, firstAt, `ends${n} * step${n}`)}`,
    ...answers(n, `last${n} * step${n}`),
  };
}

function keep(n: number, count: string, firstAt: number, ends: string): string {
  return `local lastsMs${n} = math.ceil(${ends} - now) + ${LONGER_MS}
if redis.pcall('SET', ${count}, new${n}, 'PX', lastsMs${n}).err then
  -- A full Redis takes it after a write that needs no room. Without what is over it is no longer than before.
  if from${n} > ${firstAt} then redis.call('PEXPIRE', ${count}, lastsMs${n}) end
  redis.call('SET', ${count}, new${n}, 'PX', lastsMs${n})
end`;
}

function answers(n: number, last: string) {
  const left = `math.max(0, size${n} - total${n})`;
  const fullAgainMs = `math.max(0, math.ceil(${last} - now))`;
  return {
    kept: "0",
    refusal: [left, `wait${n}`, fullAgainMs],
    admission: [left, fullAgainMs],
  };
}
