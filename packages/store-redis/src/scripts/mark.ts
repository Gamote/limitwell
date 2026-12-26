/**
 * What a correction has to know about the charge that it corrects.
 *
 * - `drainedAt`: when this charge has drained, with everything that was used before it.
 * - `undrained`: the most of it that hadn't drained when this was written.
 * - `countsUntil`: until when it counts, at a limit that counts exactly, and else 0.
 * - `atMost`: the most that can be taken off again of what counts exactly.
 */
export const MARK = `
local function newMark(limit, at, drainMs)
  return {
    drainedAt = at + drainMs,
    undrained = limit.units,
    countsUntil = limit.countsForMs > 0 and countsUntil(limit, at) or 0,
    atMost = limit.units,
  }
end

local function writeMark(mark)
  return string.format('%.17g:%.17g:%.17g:%.17g', mark.drainedAt, mark.undrained, mark.countsUntil, mark.atMost)
end
`;

export const READ_MARK = `
local function readMark(text)
  local drainedAt, undrained, countsUntil, atMost = string.match(text, '^([^:]*):([^:]*):([^:]*):([^:]*)$')
  return {
    drainedAt = tonumber(drainedAt) or 0,
    undrained = tonumber(undrained) or 0,
    countsUntil = tonumber(countsUntil) or 0,
    atMost = tonumber(atMost) or 0,
  }
end
`;

/** A mark as a list of numbers, which takes less room than its text. */
export const KEEP_MARK = `
local function packMark(mark) return { mark.drainedAt, mark.undrained, mark.countsUntil, mark.atMost } end
local function unpackMark(kept)
  return { drainedAt = kept[1], undrained = kept[2], countsUntil = kept[3], atMost = kept[4] }
end
`;
