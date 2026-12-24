import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { shortHash } from "./hash.js";

const TEXTS = ["", "ada", "42", "é漢😀", "\ud800", "a b\n", "x".repeat(1_000_000)];

it("gives the start of a text's SHA-256", () => {
  for (const text of TEXTS) {
    const expected = createHash("sha256").update(text).digest("base64url").slice(0, 16);
    expect(shortHash(text)).toBe(expected);
  }
});
