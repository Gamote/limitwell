import { expect, it, vi } from "vitest";
import type { Charge } from "../claims/charge.ts";
import { CountedBy } from "../claims/counted-by.ts";
import { type RunningWork, RunningWorks } from "./running-works.ts";

function runningWork(by: CountedBy, holds: readonly string[] = ["open"]): RunningWork {
  const charge = { by, isHereToo: false } as Charge;
  return { charge, holds, previous: undefined, next: undefined } as RunningWork;
}

it("gives out the work with a place that only the store has counted, once", () => {
  const works = new RunningWorks();
  const [first, second] = [runningWork(CountedBy.STORE), runningWork(CountedBy.STORE)];
  works.add(first);
  works.add(runningWork(CountedBy.PROCESS));
  works.add(runningWork(CountedBy.STORE, []));
  expect(works.takeOver()).toEqual([first]);
  works.add(second);
  expect(works.takeOver()).toEqual([second]);
});

it("isn't gone through for each request while the store is away", () => {
  const works = new RunningWorks();
  works.add(runningWork(CountedBy.STORE));
  const all = vi.spyOn(works, "all");
  for (let i = 0; i < 100; i++) {
    works.takeOver();
    works.add(runningWork(CountedBy.PROCESS));
  }
  expect(all).toHaveBeenCalledOnce();
});
