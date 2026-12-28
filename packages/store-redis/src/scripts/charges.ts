import {
  CHARGES_IN_FULL_AT,
  DOUBLE,
  endStep,
  IN_FULL,
  LEVEL_ALONE,
  MOST_ONE_BY_ONE,
  PACKED,
} from "./count-text.js";

/**
 * What was charged during the last period, at a limit that counts exactly. Charges that end together are one group. All
 * groups stay in the bytes in which they are stored, the first one to end first, since most calls look at two of them.
 */
export const CHARGES = `
-- What \`struct\` calls a number of this width, and its bytes. One of no bytes is read as 0.
local function readWidth(width)
  if width == ${DOUBLE} then return 'd', 8 end
  return 'I' .. width, width
end

-- How charges are written in the form with this first byte.
local function readForm(byte, stepMs)
  if byte == ${IN_FULL} then
    return { byte = byte, head = '>dd', group = '>dd', each = 16, stepMs = 1, mostUnits = math.huge }
  end
  local ends, endBytes = readWidth(math.floor((byte - ${PACKED}) / 8))
  local units, unitBytes = readWidth(byte % 8)
  return {
    byte = byte,
    head = '>d' .. units,
    group = '>' .. ends .. units,
    each = endBytes + unitBytes,
    stepMs = stepMs,
    mostUnits = unitBytes == 0 and ${MOST_ONE_BY_ONE} or 256 ^ unitBytes - 1,
    isOneByOne = unitBytes == 0,
    wrapsAt = 256 ^ endBytes,
  }
end

-- The packed form of this limit. Made only when it is needed, since most callers have nothing stored.
local function ownForm(limit)
  limit.form = limit.form or readForm(limit.packedForm, limit.groupMs)
  return limit.form
end

local function countsUntil(limit, at)
  return ${endStep("at", "limit.countsForMs", "limit.groupMs")} * limit.groupMs
end

-- When the group at this byte ends, and its units.
local function groupAt(charges, i)
  local form = charges.form
  local ends, units = struct.unpack(form.group, charges.groups, i)
  if not form.wrapsAt then return ends, units end
  local last = charges.last / form.stepMs
  return (last - (last - ends) % form.wrapsAt) * form.stepMs, form.isOneByOne and 1 or units
end

local function writeGroup(form, ends, units)
  if units <= 0 then return '' end
  if not form.wrapsAt then return struct.pack(form.group, ends, units) end
  local group = struct.pack(form.group, ends / form.stepMs % form.wrapsAt, units)
  return form.isOneByOne and string.rep(group, units) or group
end

local changeForm

-- Adds so many units to those that end then, or takes them away, down to none.
local function changeCharge(charges, units, ends)
  charges.form = charges.form or ownForm(charges.limit)
  if charges.total + units > charges.form.mostUnits then changeForm(charges, readForm(${IN_FULL})) end
  local form, groups = charges.form, charges.groups
  local before, behind, held = #groups, #groups, 0
  -- From the newest one on, which nearly always is the one.
  while before > 0 do
    local groupEnds, groupUnits = groupAt(charges, before - form.each + 1)
    if groupEnds < ends then break end
    before = before - form.each
    if groupEnds > ends then behind = before else held = held + groupUnits end
  end
  local rest = math.max(0, held + units)
  charges.total = charges.total + rest - held
  charges.last = math.max(charges.last, ends)
  charges.groups = string.sub(groups, 1, before) .. writeGroup(form, ends, rest) .. string.sub(groups, behind + 1)
  if rest == 0 and behind == #groups then
    charges.last = before > 0 and groupAt(charges, before - form.each + 1) or 0
  end
end

-- Writes every group anew. None ends later than \`latest\`.
function changeForm(charges, form, latest)
  local old = { form = charges.form, groups = charges.groups, last = charges.last }
  charges.form, charges.groups, charges.total, charges.last = form, '', 0, 0
  for i = 1, #old.groups, old.form.each do
    local ends, units = groupAt(old, i)
    changeCharge(charges, units, math.min(ends, latest or ends))
  end
end

local function chargesText(charges, form)
  if charges.form.byte ~= form.byte then changeForm(charges, form) end
  local total = form.isOneByOne and 0 or charges.total
  return struct.pack(form.head, charges.last / form.stepMs, total) .. charges.groups
end

-- Without those that are over. Whether there were some, or the clock went back, stands in \`isTidied\`.
local function readGroups(limit, text)
  local charges = { limit = limit, groups = '', total = 0, last = 0 }
  local byte, at = text and string.byte(text), 2
  if not byte or byte == ${LEVEL_ALONE} then return charges end
  if byte == ${IN_FULL} then
    if #text < ${CHARGES_IN_FULL_AT} then return charges end
    at = ${CHARGES_IN_FULL_AT}
  end
  local form = byte == limit.packedForm and ownForm(limit) or readForm(byte, limit.groupMs)
  charges.form = form
  local last, total, from = struct.unpack(form.head, text, at)
  charges.isTidied = last * form.stepMs <= now
  if charges.isTidied then return charges end
  charges.last, charges.groups = last * form.stepMs, text
  if form.isOneByOne then total = (#text - from + 1) / form.each end
  local ends, units = groupAt(charges, from)
  while ends <= now do
    total, from, charges.isTidied = total - units, from + form.each, true
    ends, units = groupAt(charges, from)
  end
  charges.total, charges.groups = total, string.sub(text, from)
  return charges
end

local function readCharges(limit, text, ended)
  local charges, newest = readGroups(limit, text), countsUntil(limit, now)
  charges.newest = newest
  -- The clock went back, and nothing counts for longer than a period from now.
  if charges.last > newest then
    changeForm(charges, charges.form, newest)
    charges.isChanged, charges.isTidied, charges.isTurnedBack = true, true, true
  end
  -- Attempts whose end nobody told.
  for _, place in ipairs(ended) do
    local ends = math.min(countsUntil(limit, place.at), newest)
    if ends > now then changeCharge(charges, place.units, ends) end
    charges.isChanged = true
  end
  return charges
end

-- How long until so many units have stopped counting.
local function waitForChargesMs(charges, units)
  if units <= 0 then return 0 end
  for i = 1, #charges.groups, charges.form.each do
    local ends, held = groupAt(charges, i)
    units = units - held
    if units <= 0 then return ends - now end
  end
  return charges.last - now
end

-- In how many milliseconds how many units have stopped counting, soonest first.
local function describeFrees(charges)
  if charges.total == 0 then return '' end
  local frees, last, together = {}, nil, 0
  for i = 1, #charges.groups, charges.form.each do
    local ends, units = groupAt(charges, i)
    together = ends == last and together + units or units
    if ends ~= last then frees[#frees + 1] = '' end
    frees[#frees] = string.format('%.0f:%.0f', math.ceil(ends - now), together)
    last = ends
  end
  return table.concat(frees, ',')
end
`;
