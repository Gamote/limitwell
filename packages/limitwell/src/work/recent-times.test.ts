import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RecentTimes } from "./recent-times.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
});
afterEach(() => {
  vi.useRealTimers();
});

it("knows a time for as long as it has to, whatever else happens, and forgets it later", () => {
  const times = new RecentTimes(1000);
  times.set("first", 1);
  vi.advanceTimersByTime(900);
  times.set("ada", 2);
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(100);
    times.set("another", i);
    expect(times.get("ada")).toBe(2);
  }
  for (let i = 0; i < 2; i++) {
    vi.advanceTimersByTime(1001);
    times.set("another", i);
  }
  expect(times.get("ada")).toBeUndefined();
});
