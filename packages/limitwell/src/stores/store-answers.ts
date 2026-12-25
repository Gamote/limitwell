import { isUsable, isWhole } from "../limits/size.js";
import {
  NEVER,
  type StoreAnswer,
  type StoreLimit,
  type StoreLimitAnswer,
  type StorePart,
  type StorePlace,
} from "./store.js";

/** What a store answered to a check. Throws for what makes no sense, so that it counts as a failure of the store. */
export function readStoreAnswer(limits: readonly StoreLimit[], answer: unknown): StoreAnswer {
  const { admitted, limits: entries } = (answer ?? {}) as Partial<StoreAnswer>;
  if (typeof admitted !== "boolean")
    throw new Error("A store's answer to check() needs `admitted`");
  const answers = readLimitAnswers(limits, entries);
  const enforced = answers.filter((_, at) => limits[at]?.enforced);
  if (admitted && !enforced.every(({ charged }) => charged))
    throw new Error("A store let a request in, and didn't charge every limit");
  if (!admitted && enforced.every(({ room }) => room))
    throw new Error("A store refused a request, and no limit without room says why");
  return { admitted, limits: answers };
}

/** One mark for each part of an end, in their order. */
export function readMarks(parts: readonly StorePart[], answer: unknown): readonly string[] {
  if (
    Array.isArray(answer) &&
    answer.length === parts.length &&
    answer.every((mark) => typeof mark === "string")
  )
    return answer;
  throw new Error("A store has to answer to finish() with one mark for each part");
}

/** The places that were gone, by their position. */
export function readGone(places: readonly StorePlace[], answer: unknown): readonly number[] {
  if (Array.isArray(answer) && answer.every((at) => places[at] !== undefined)) return answer;
  throw new Error(
    "A store has to answer to renew() with the positions of the places that are gone",
  );
}

/** One answer for each limit, in their order. */
export function readLimitAnswers(
  limits: readonly StoreLimit[],
  answers: unknown,
): readonly StoreLimitAnswer[] {
  if (Array.isArray(answers) && answers.length === limits.length && answers.every(isLimitAnswer))
    return answers;
  throw new Error(
    "A store has to answer with one entry for each limit: `room`, `charged`, `left`, `waitMs`, `fullAgainMs` and `mark`",
  );
}

function isLimitAnswer(entry: unknown): entry is StoreLimitAnswer {
  if (typeof entry !== "object" || entry === null) return false;
  const { room, charged, left, waitMs, lookAgainMs, fullAgainMs, mark } =
    entry as Partial<StoreLimitAnswer>;
  return (
    typeof room === "boolean" &&
    typeof charged === "boolean" &&
    typeof mark === "string" &&
    isWhole(left) &&
    isUsable(fullAgainMs) &&
    (waitMs === undefined || waitMs === NEVER || isUsable(waitMs)) &&
    (lookAgainMs === undefined || isUsable(lookAgainMs))
  );
}
