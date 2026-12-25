import { expect, it } from "vitest";
import { TestClock, TooSlowError } from "./time.js";

it("tells of a broken rule before a slow computer, when both happen side by side", async () => {
  const errors = [new TooSlowError("too slow"), new Error("a rule is broken")];
  const runBoth = new TestClock().runAll(errors, (error) => Promise.reject(error));
  await expect(runBoth).rejects.toBe(errors[1]);
});
