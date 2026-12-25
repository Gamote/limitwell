import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FirstAnswers } from "./first-answers.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
});
afterEach(() => {
  vi.useRealTimers();
});

it("keeps an answer for two minutes and no longer, for one call of one process", () => {
  const answers = new FirstAnswers();
  const call = { process: "p", number: 1 };
  answers.keep(call, false);
  vi.advanceTimersByTime(119_999);
  answers.keep({ process: "p", number: 2 }, true);
  expect(answers.find(call)).toBe(false);
  expect(answers.find({ process: "q", number: 1 })).toBeUndefined();
  vi.advanceTimersByTime(1);
  expect(answers.find(call)).toBeUndefined();
  expect(answers.find({ process: "p", number: 2 })).toBe(true);
});
