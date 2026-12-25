import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { REMEMBER_CALLS_MS } from "../store.ts";
import { ChecksUnderWay } from "./checks-under-way.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
});
afterEach(() => {
  vi.useRealTimers();
});

const first = { process: "one", number: 1 };
const second = { process: "one", number: 2 };

it("a check can arrive until its last copy was answered, whatever else is on its way", () => {
  const underWay = new ChecksUnderWay();
  underWay.begin(first);
  underWay.begin(first);
  underWay.begin(second);
  underWay.end(first);
  expect(underWay.mayArrive(first)).toBe(true);
  underWay.end(first);
  expect([first, second].map((check) => underWay.mayArrive(check))).toEqual([false, true]);
});

it("a check that failed can arrive for two minutes more, and is forgotten then", () => {
  const underWay = new ChecksUnderWay();
  underWay.begin(first);
  underWay.fail(first);
  const mayArriveAfter = (ms: number) => {
    vi.advanceTimersByTime(ms);
    underWay.begin(second);
    return underWay.mayArrive(first);
  };
  expect(mayArriveAfter(REMEMBER_CALLS_MS - 1)).toBe(true);
  expect(mayArriveAfter(1)).toBe(false);
});

it("a check of a process that isn't here can always arrive", () => {
  expect(new ChecksUnderWay().mayArrive(first)).toBe(true);
});
