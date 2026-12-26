import { NEVER, type StoreLimit, type StoreLimitAnswer } from "limitwell/store";
import { hasLine } from "./scripts/next-server.js";

const FIELDS = 7;

/** Reads what `DESCRIBE_COUNT` has written. A client can be set to hand over numbers as text, or text as bytes. */
export function readLimitAnswers(
  limits: readonly StoreLimit[],
  values: readonly unknown[],
): readonly StoreLimitAnswer[] {
  return limits.map((limit, position) => {
    const at = position * FIELDS;
    const [hasRoom, isCharged, left, wait, fullAgainMs, mark, last = ""] = values
      .slice(at, at + FIELDS)
      .map(String);
    const room = hasRoom === "1";
    return {
      room,
      charged: isCharged === "1",
      left: Number(left),
      ...(wait === "" ? {} : { waitMs: wait === NEVER ? NEVER : Number(wait) }),
      fullAgainMs: Number(fullAgainMs),
      mark: mark ?? "",
      ...(limit.tellFrees && !room ? { frees: readFrees(last) } : {}),
      ...(hasLine(limit) && last !== "" ? { lookAgainMs: Number(last) } : {}),
    };
  });
}

function readFrees(text: string): readonly (readonly [ms: number, units: number])[] {
  if (text === "") return [];
  return text.split(",").map((free) => {
    const [ms, units] = free.split(":");
    return [Number(ms), Number(units)];
  });
}
