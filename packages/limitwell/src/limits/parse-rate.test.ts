import { expect, it } from "vitest";
import { Burst } from "./choices.js";
import { readSettings } from "./limit.js";
import { parseRate } from "./parse-rate.js";
import { rate } from "./rate.js";

it.each([
  ["100/minute", 100, { minutes: 1 }],
  ["5/15 minutes", 5, { minutes: 15 }],
  ["1 / hour", 1, { hours: 1 }],
])("reads %s", (text, size, period) => {
  const read = (limit: ReturnType<typeof rate>) => readSettings(limit, "perUser");
  expect(read(parseRate(text))).toEqual(read(rate(size, period)));
  const burst = Burst.WHOLE_LIMIT;
  expect(read(parseRate(text, { burst }))).toEqual(read(rate(size, period, { burst })));
});

it.each([
  "",
  "100",
  "/minute",
  "100/",
  "100/fortnight",
  "-5/minute",
  "1e3/minute",
  "100/minute extra",
  undefined,
  5n,
])("throws for %s, and shows how to write it", (text) => {
  expect(() => parseRate(text as string)).toThrow(/100\/minute/);
});
