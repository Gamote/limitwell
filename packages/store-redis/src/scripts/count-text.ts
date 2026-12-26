import type { StoreLimit } from "limitwell/store";

/**
 * What is stored of a rate or of failures: one text of bytes. In each number the highest byte comes first, and `d` is one of
 * eight bytes with a fraction. The first byte says what follows:
 *
 * - `LEVEL_ALONE`: what drains, as `d used, d at, d microsecondsPerUnit`.
 * - `IN_FULL`: the same and `d pausedUntil` or 0. Then the charges, if there are any: `d last, d total`, and for each group
 *   `d ends, d units`. For what is rare: a pause, a level beside charges, and more units than the limit lets expect.
 * - `packedForm`: charges alone, as `d last, total`, and for each group its end and its units. Ends are counted in steps of
 *   `groupMs`, and that of a group is only the rest of a division. Where units have no bytes, neither has the total, and each
 *   group is one unit.
 */
export const LEVEL_ALONE = 1;
export const IN_FULL = 2;
/** Where charges begin that are written in full. */
export const CHARGES_IN_FULL_AT = 34;
/** So many units at most are kept one by one, each as the time at which it ends. */
export const MOST_ONE_BY_ONE = 127;
/** The first bytes of all packed forms begin here. */
export const PACKED = 64;
/**
 * The width of a number that is stored with eight bytes and a fraction. Every other width is that many bytes of a whole
 * number, four at most: `struct` packs those as a `long` of C, which has no more on a server of 32 bits.
 */
export const DOUBLE = 5;

/** The form in which charges alone are stored, as the first byte of the text: how wide the end of a group is, and its units. */
export function packedForm(limit: StoreLimit): number {
  const { size, countsForMs, groupMs } = limit;
  // No two ends in one text are further apart.
  const endWidth = widthFor(Math.ceil(countsForMs / groupMs));
  const mostUnits = 2 ** (Math.floor(Math.log2(Math.max(1, size))) + 1) - 1;
  return PACKED + 8 * endWidth + (isOneByOne(limit) ? 0 : widthFor(mostUnits));
}

/** In Lua: when what is charged at this time stops counting, in steps of `groupMs`. */
export function endStep(at: string, countsForMs: string, groupMs: string): string {
  return `math.ceil((${at} + ${countsForMs}) / ${groupMs})`;
}

/** Whether every unit of such a limit is stored by itself, as the time at which it ends. */
export function isOneByOne({ size, groupMs }: StoreLimit): boolean {
  return size <= MOST_ONE_BY_ONE && groupMs === 1;
}

/** What is written in a packed form, for `struct`. All of it stands behind the first byte. */
export function readForm(form: number) {
  const ends = readWidth(Math.floor((form - PACKED) / 8));
  const units = readWidth(form % 8);
  return {
    isOneByOne: units.bytes === 0,
    /** When the last one ends, and all units together. */
    head: `d${units.letters}`,
    /** When a group ends, and its units. */
    group: `${ends.letters}${units.letters}`,
    /** The bytes of a group, and where the first one begins. */
    each: ends.bytes + units.bytes,
    firstAt: 10 + units.bytes,
    wrapsAt: 256 ** ends.bytes,
  };
}

function widthFor(most: number): number {
  let width = 1;
  while (width < DOUBLE && most >= 256 ** width) width++;
  return width;
}

function readWidth(width: number) {
  if (width === DOUBLE) return { letters: "d", bytes: 8 };
  return { letters: width === 0 ? "" : `I${width}`, bytes: width };
}

/** Writes what `LEVEL` and `CHARGES` have read and changed. */
export const CHANGE_COUNT_TEXT = `
-- It is kept until nothing is used any more, and for so long at least.
local function writeText(count, limit, leastMs)
  local level, charges, text = count.level, count.charges, nil
  if charges and charges.total <= 0 then charges = nil end
  local hasLevel = level.used > 0 or level.pausedUntil ~= nil
  if not hasLevel and not charges then
    if count.isStored then redis.call('DEL', limit.countKey) end
    return
  end
  if not hasLevel and charges.total <= ownForm(limit).mostUnits then
    text = string.char(limit.packedForm) .. chargesText(charges, ownForm(limit))
  elseif charges or level.pausedUntil then
    local pausedUntil = level.pausedUntil or 0
    text = struct.pack('>Bdddd', ${IN_FULL}, level.used, level.at, level.microsecondsPerUnit, pausedUntil)
      .. (charges and chargesText(charges, readForm(${IN_FULL})) or '')
  else
    text = struct.pack('>Bddd', ${LEVEL_ALONE}, level.used, level.at, level.microsecondsPerUnit)
  end
  local lastsMs = math.max(drainMs(level, limit), charges and charges.last - now or 0, leastMs or 0)
  local lastsFor = lifetime(lastsMs)
  if redis.pcall('SET', limit.countKey, text, 'PX', lastsFor).err then
    -- A full Redis takes it after a write that needs no room. So a caller whose oldest requests are over gets in again.
    if charges and charges.isTidied then redis.call('PEXPIRE', limit.countKey, lastsFor) end
    redis.call('SET', limit.countKey, text, 'PX', lastsFor)
  end
  count.isStored = true
end
`;
