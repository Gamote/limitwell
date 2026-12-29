import type { Held } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import { isSameCaller } from "../callers/same-caller.js";
import { joinHeld } from "./join-held.js";
import type { LimitedRequest } from "./limited-request.js";
import { listPassed } from "./passed.js";

/** What one line of the app holds for a request. */
interface Line {
  readonly held: Held;
  readonly counted: NonNullable<LimitedRequest["counted"]>;
}

/** What a request holds from all the lines that it has met, as one. */
export function describeAllHeld(request: object, adapter: Adapter): Held | undefined {
  const lines = listPassed(request, adapter).flatMap((limited): readonly Line[] => {
    const held = limited.describeHeld();
    return held === undefined ? [] : [{ held, counted: limited.counted ?? {} }];
  });
  return joinHeld(
    lines.map(({ held }) => held),
    (real) => {
      for (const [{ held }, cost] of shareCost(adapter, lines, real)) held.setCost(cost);
    },
  );
}

/**
 * The real cost is that of the whole request. When several lines have charged the same caller at the same limit, only one
 * of them may charge it: the one with the most limits, since a line charges all of its limits alike.
 */
function shareCost(
  adapter: Adapter,
  lines: readonly Line[],
  real: Readonly<Record<string, unknown>>,
): readonly (readonly [Line, Record<string, number>])[] {
  const shares = lines.map((line) => [line, { ...real } as Record<string, number>] as const);
  if (typeof real !== "object" || real === null) return shares.map(([line]) => [line, real]);
  for (const unit of Object.keys(real)) {
    const listCharged = ({ held }: Line) =>
      Object.keys(held.limits).filter((limit) => adapter.unit(limit) === unit);
    const paid: (readonly [limit: string, caller: unknown])[] = [];
    const largestFirst = [...shares].sort(
      ([one], [other]) => listCharged(other).length - listCharged(one).length,
    );
    for (const [line, share] of largestFirst) {
      const charged = listCharged(line).map((limit) => [limit, line.counted[limit]] as const);
      const isPaid = charged.every(([limit, caller]) =>
        paid.some(([known, payer]) => known === limit && isSameCaller(payer, caller)),
      );
      if (charged.length > 0 && isPaid) share[unit] = 0;
      paid.push(...charged);
    }
  }
  return shares;
}
