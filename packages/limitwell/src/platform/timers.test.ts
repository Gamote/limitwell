import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { after } from "./timers.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("still waits for a whole second when a moment of it has passed already", () => {
  const work = vi.fn();
  after(999.97, work);
  vi.advanceTimersByTime(999);
  expect(work).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(work).toHaveBeenCalledOnce();
});
