import { expect, it, vi } from "vitest";
import { REMEMBER_CALLS_MS, type StoreLimit } from "../stores/store.js";
import { exactRate, openWork } from "../stores/suite/limits.js";
import { createJob } from "./finish-job.js";
import { LateCalls } from "./late-calls.js";

function createEnd(check: number) {
  const partAt = (limit: StoreLimit) => {
    return { name: limit.key, unit: undefined, limit, here: limit, mark: "", units: 1 };
  };
  const place = { part: partAt(openWork(5)), cost: 0 };
  const charge = { part: partAt(exactRate(5, 1000)), cost: 0 };
  return { place, end: createJob(1, check, [place, charge]) };
}

it("answers a place that has ended with the next call that is over, however often its end was sent", () => {
  const calls = new LateCalls();
  const { place, end } = createEnd(7);
  calls.add(7);
  calls.add(7);
  expect(calls.end(7)).toEqual([]);
  calls.noteEnds(end);
  calls.noteEnds(end);
  expect(calls.end(7)).toEqual([place]);
});

it("answers it once, until it ends again, and forgets the check with its last call", () => {
  const calls = new LateCalls();
  const { place, end } = createEnd(7);
  for (let i = 0; i < 3; i++) calls.add(7);
  calls.noteEnds(end);
  expect([calls.end(7), calls.end(7)]).toEqual([[place], []]);
  calls.noteEnds(end);
  expect(calls.end(7)).toEqual([place]);
  calls.noteEnds(end);
  calls.add(7);
  expect(calls.end(7)).toEqual([]);
});

it("forgets a check whose call never ends two minutes after its last one", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    const calls = new LateCalls();
    const [first, second] = [createEnd(1), createEnd(2)];
    for (const [check, { end }] of [first, second].entries()) {
      calls.add(check + 1);
      calls.noteEnds(end);
    }
    vi.advanceTimersByTime(REMEMBER_CALLS_MS - 1);
    calls.add(1);
    vi.advanceTimersByTime(1);
    calls.add(3);
    expect([calls.end(1), calls.end(2)]).toEqual([[first.place], []]);
  } finally {
    vi.useRealTimers();
  }
});
