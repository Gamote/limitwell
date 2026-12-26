import { LimitKind } from "limitwell";
import type { StoreAnswer, StoreLimit, StoreLimitAnswer } from "limitwell/store";
import { type ShortLimit, ShortOutcome } from "./scripts/short/check.js";

/** What the short script has in its own order, in the order of the request. */
export function inOrderOfRequest<Item>(
  limits: readonly ShortLimit[],
  items: readonly Item[],
): readonly Item[] {
  if (limits.length === 1) return items;
  const ordered: Item[] = [];
  for (const [i, { position }] of limits.entries()) ordered[position] = items[i] as Item;
  return ordered;
}

/** What the short script answered when it has decided. */
export function readShortAnswer(
  limits: readonly ShortLimit[],
  numbers: readonly number[],
): StoreAnswer {
  const admitted = numbers[0] === ShortOutcome.ADMITTED;
  let read = 1;
  const next = () => numbers[read++] ?? 0;
  const decidedAt = admitted ? next() / 1000 : undefined;
  const answers = limits.map(({ limit }) => readLimitAnswer(limit, decidedAt, next));
  return { admitted, limits: inOrderOfRequest(limits, answers) };
}

/** `decidedAt` is absent for a refusal. */
function readLimitAnswer(
  limit: StoreLimit,
  decidedAt: number | undefined,
  next: () => number,
): StoreLimitAnswer {
  const charged = decidedAt !== undefined;
  const left = next();
  if (limit.kind === LimitKind.CONCURRENCY) {
    const room = charged || left > 0;
    return { room, charged, left, ...(room ? { waitMs: 0 } : {}), fullAgainMs: 0, mark: "" };
  }
  const waitMs = charged ? 0 : next();
  const drain = next();
  // A pace tells it in nanoseconds to whoever gets in.
  const drainMs = charged && limit.countsForMs === 0 ? drain / 1e6 : drain;
  const mark = charged ? markCharge(limit, decidedAt, drainMs) : "";
  return { room: waitMs === 0, charged, left, waitMs, fullAgainMs: Math.ceil(drainMs), mark };
}

/** Open work that has its place already was let in then. `states` are what its limits say now. */
export function readRepeatedWork(states: readonly StoreLimitAnswer[]): StoreAnswer {
  return {
    admitted: true,
    limits: states.map((state) => ({ ...state, room: true, charged: true, waitMs: 0 })),
  };
}

/** The mark of one unit, as `MARK` writes it. */
function markCharge(limit: StoreLimit, decidedAt: number, drainMs: number): string {
  const { countsForMs, groupMs } = limit;
  if (countsForMs === 0) return `${decidedAt + drainMs}:1:0:1`;
  return `${decidedAt}:1:${Math.ceil((decidedAt + countsForMs) / groupMs) * groupMs}:1`;
}
