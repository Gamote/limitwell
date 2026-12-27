import { expect, it } from "vitest";
import { goesOnTooEarly } from "./fastify-exchange.ts";

it.each([
  ["5.0.0", true],
  ["5.9.0", true],
  ["5.12.8", true],
  ["5.12.9", false],
  ["5.12.10", false],
  ["5.13.0", false],
  ["6.0.0-rc.0", false],
  ["6.0.0", false],
])(
  "knows whether Fastify %s goes on behind `await reply` when the caller leaves: %s",
  (version, isEarly) => {
    expect(goesOnTooEarly({ version })).toBe(isEarly);
  },
);
