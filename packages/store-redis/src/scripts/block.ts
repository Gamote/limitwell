/** Keeps a caller out who was over a limit. */
export const BLOCK = `
local function readBlock(limit)
  local text = redis.call('GET', limit.blockKey)
  if not text then return end
  local endsAt, times, forgetAt, at = string.match(text, '^(%S+) (%S+) (%S+) (%S+)$')
  local block = {
    endsAt = tonumber(endsAt),
    times = tonumber(times),
    forgetAt = tonumber(forgetAt),
    at = tonumber(at),
  }
  if block.forgetAt <= now then return end
  -- The clock went back: the block lasts as long as it did.
  if block.at > now then
    local back = block.at - now
    block.endsAt, block.forgetAt, block.at = block.endsAt - back, block.forgetAt - back, now
    block.isChanged = true
  end
  return block
end

local function blockedForMs(count)
  return count.block and math.max(0, count.block.endsAt - now) or 0
end
`;

/** Begins a block, and writes what `BLOCK` has read. */
export const BEGIN_BLOCK = `
local function writeBlock(block, limit)
  local text = string.format('%.17g %.0f %.17g %.17g', block.endsAt, block.times, block.forgetAt, block.at)
  redis.call('SET', limit.blockKey, text, 'PX', lifetime(block.forgetAt - now))
end

-- Each lasts twice as long as the one before, and at least until nothing is used any more.
local function beginBlock(count, limit)
  local times = count.block and count.block.times or 0
  local lastsMs = math.max(math.min(limit.blockMostMs, limit.blockFirstMs * 2 ^ times), endMs(count, limit))
  local endsAt = now + lastsMs
  count.block = {
    endsAt = endsAt,
    times = times + 1,
    forgetAt = endsAt + limit.blockMostMs,
    at = now,
  }
  writeBlock(count.block, limit)
end

-- Does a check that was told to wait so long begin one?
local function beginsBlock(count, waitMs)
  if count.level.pausedUntil or blockedForMs(count) > 0 then return false end
  return type(waitMs) == 'number' and waitMs > 0
end
`;
