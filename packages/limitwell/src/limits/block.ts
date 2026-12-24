import { describe } from "../reports/describe.js";
import { type Duration, durationMs } from "./duration.js";
import { LimitKind, type LimitSettings } from "./limit.js";
import { LimitError } from "./limit-error.js";
import { readOptions } from "./own-options.js";

/** How long the first block lasts, and how long any may last at most. */
export interface BlockSettings {
  readonly firstMs: number;
  readonly mostMs: number;
}

/** Checks the option `block` beside the settings that go together with it, or don't. */
export function checkBlock(
  block: unknown,
  { kind, periodMs, unit, wait }: Pick<LimitSettings, "kind" | "periodMs" | "unit" | "wait">,
): BlockSettings | undefined {
  if (block === undefined) return undefined;
  if (typeof block !== "object" || block === null)
    throw new LimitError(
      `block is ${describe(block)}. Write how long the first one lasts: block: { for: { minutes: 10 } }`,
    );
  const { for: first, upTo } = readOptions(block, ["for", "upTo"], "block");
  const firstMs = durationMs(first as Duration, "block.for");
  const mostMs = upTo === undefined ? firstMs : durationMs(upTo as Duration, "block.upTo");
  if (firstMs < periodMs)
    throw new LimitError(
      "The block is shorter than the time of the limit, and for that long a caller who has used up everything stays out anyway. Write at least the same time in block.for",
    );
  if (mostMs < firstMs)
    throw new LimitError(
      "block.upTo is shorter than block.for. It is the longest that a block can get, after several in a row",
    );
  if (unit !== undefined)
    throw new LimitError(
      `A limit that counts ${unit} can't block: what a request really cost is often known only later, and the block would begin or end at the wrong time. Put the block on a second limit that counts requests`,
    );
  // Attempts wait only for others that are still being checked, and nobody has passed the limit then.
  if (wait !== undefined && kind !== LimitKind.FAILURES)
    throw new LimitError(
      "A limit can't both wait and block: whoever waits for room hasn't passed the limit yet. Leave out waitUpTo or block",
    );
  return { firstMs, mostMs };
}
