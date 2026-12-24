import { expect, it } from "vitest";
import { knowCaller, PLAIN_NAMES } from "./caller-key.js";

it("keeps no name in memory that is longer than a hash is worth", () => {
  const known = ["x".repeat(64), "x".repeat(65)].map((name) => knowCaller(name, PLAIN_NAMES).key);
  expect(known[0]).toBe("x".repeat(64));
  expect(known[1]).toMatch(/^#[\w-]{16}$/);
});
