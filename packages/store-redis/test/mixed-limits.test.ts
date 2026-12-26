import { LimitKind } from "limitwell";
import type { Store, StoreLimit } from "limitwell/store";
import { describe, expect, it } from "vitest";
import { everyKind, quotaUntil } from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { hasPlaces } from "../src/scripts/limits.ts";
import { openStoresOn } from "./open-stores.ts";
import { programs, startServer } from "./servers.ts";

const PLACE_MS = 1000;
const kinds = everyKind(5, HOUR_MS, { units: 2, tellFrees: true });
/** Each kind is in every second one. */
const mixes = Array.from({ length: 2 ** kinds.length - 1 }, (_, i) =>
  kinds.filter((_, kind) => ((i + 1) >> kind) % 2 === 1),
);

/** The same limit with a block, if it can have one. */
function addBlock(limit: StoreLimit): StoreLimit {
  if (limit.kind === LimitKind.CONCURRENCY || limit.kind === LimitKind.QUOTA) return limit;
  return { ...limit, size: 1, units: 1, block: { firstMs: HOUR_MS, mostMs: 24 * HOUR_MS } };
}

describe.each(programs)("every mix of kinds of limit in one call, on $name", (program) => {
  // A script has only what its limits use, so one that lacks something fails here.
  it.each([
    { title: "", prepare: (limit: StoreLimit) => limit },
    { title: ", with blocks", prepare: addBlock },
  ])(
    "is decided, ended, corrected, renewed, looked at and forgotten$title",
    async ({ prepare }) => {
      const server = await startServer(program);
      const opened = await openStoresOn(() => server)(1);
      try {
        for (const [i, mix] of mixes.entries()) {
          const what = mix.map((kind) => kind.what).join(", ");
          const [store] = opened.stores;
          if (store === undefined) throw new Error("no store was opened");
          const clock = new TestClock(opened.moveClock);
          const process = new StoreProcess(store, `mix-${i}`, clock);
          const limits = mix.map(({ limit }) => prepare(limit));
          const work = await process.check(limits);
          expect(work.admitted, what).toBe(true);
          await process.finish(work, ...limits.map(() => 1));
          await process.finish(work, ...limits.map(({ block }) => (block === undefined ? 9 : 0)));
          await process.reset(...limits.filter(({ kind }) => kind !== "CONCURRENCY"));

          const lost = await process.check(limits, PLACE_MS);
          await process.renew(
            limits.filter(({ kind }) => hasPlaces(kind)).map((limit) => ({ work: lost, limit })),
            PLACE_MS,
          );
          await clock.waitFor(2 * PLACE_MS);
          // Whatever counts over time is used by then, also for an attempt whose end nobody told.
          const overTime = limits.filter(({ kind }) => kind !== "CONCURRENCY");
          const more = limits.map((limit) => ({
            ...limit,
            units: limit.block === undefined ? 4 : 1,
          }));
          const answers = await process.inspectAll(more);
          expect(answers.filter(({ room }) => !room).length, what).toBe(overTime.length);
          // It writes down what is over, and the next one has to find that after the clock went back.
          const first = await process.check(more);
          expect(first.admitted, what).toBe(overTime.length === 0);
          await clock.jump(-HOUR_MS / 2);
          expect((await process.check(more)).admitted, what).toBe(false);
          expect(await process.reset(...limits), what).toBe(overTime.length > 0);
        }
      } finally {
        await opened.close?.();
        await server.close();
      }
    },
  );

  it("a reset that can't be done at one limit forgets nothing at the others", async () => {
    const server = await startServer(program);
    const opened = await openStoresOn(() => server)(1);
    try {
      const process = new StoreProcess(opened.stores[0] as Store, "test", new TestClock());
      const limits = kinds.map(({ limit }) => limit).filter(({ kind }) => !hasPlaces(kind));
      for (const limit of limits) await process.check(limit);
      const used = await Promise.all(limits.map((limit) => process.left(limit)));
      // The clock of the server is in none of these periods.
      const lost = quotaUntil(4, 5, { key: "lost" });
      await expect(process.reset(...limits, lost)).rejects.toThrow("too far apart");
      expect(await Promise.all(limits.map((limit) => process.left(limit)))).toEqual(used);
    } finally {
      await opened.close?.();
      await server.close();
    }
  });
});
