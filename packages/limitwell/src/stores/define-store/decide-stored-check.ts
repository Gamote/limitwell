import { countNow, describeCount, waitForRoom } from "../../counting/count.js";
import { decideCheck, placeName } from "../../counting/decide.js";
import { hasPlaces } from "../../limits/limit.js";
import type { StoreAnswer, StoreCheck, StoreLimit, StoreLimitAnswer } from "../store.js";
import type { StoredCounts } from "./stored-counts.js";

/** Decides a check. One that was admitted before is admitted again, and charges nothing. */
export function decideStoredCheck(
  counts: StoredCounts,
  check: StoreCheck,
  now: number,
): StoreAnswer {
  const { process, number, limits, placeLastsMs } = check;
  const marks = limits.flatMap((limit) => counts.findMark(limit, check) ?? []);
  // Known at some of them only, it was sent again after its answer, when each count has begun to forget it by itself.
  if (marks.length === limits.length)
    return {
      admitted: true,
      limits: limits.map((limit, i) => describeAgain(counts, limit, marks[i], now)),
    };
  const asked = limits.map((limit) => ({ limit }));
  const answer = decideCheck(counts.find, { from: check, number, asked, marks: true }, now);
  if (!answer.admitted) return answer;
  for (const [i, limit] of limits.entries()) {
    if (hasPlaces(limit.kind))
      counts.keepPlaceUntil(limit, placeName(process, number), now + placeLastsMs);
    counts.remember(limit, check, answer.limits[i]?.mark ?? "");
  }
  return answer;
}

/** `charged` and the mark as they were the first time, and all else as it is now. */
function describeAgain(
  counts: StoredCounts,
  limit: StoreLimit,
  mark: string | undefined,
  now: number,
): StoreLimitAnswer {
  const count = countNow(counts.find(limit).get(), limit, now);
  if (!mark) return describeCount(count, limit, waitForRoom(count, limit), false);
  return describeCount(count, limit, 0, true, mark);
}
