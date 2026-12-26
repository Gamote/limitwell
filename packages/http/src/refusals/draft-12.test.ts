import type { Policy } from "limitwell/adapter";
import { describe, expect, it } from "vitest";
import { describeAllowed, describeLeft } from "./draft-12.js";

const MINUTE = 60_000;
const DAY = 86_400_000;

const perMinute = { name: "api", most: 60, windowMs: MINUTE, isSteady: true };
const perMonth = { name: "month", most: 1_000_000, windowMs: 31 * DAY, isSteady: false };

describe("the header that says what is allowed", () => {
  it.each<{ what: string; policies: readonly Policy[]; says: string }>([
    { what: "a rate", policies: [perMinute], says: '"api";q=60;w=60' },
    { what: "a month", policies: [perMonth], says: '"month";q=1000000' },
    {
      what: "several",
      policies: [perMinute, perMonth],
      says: '"api";q=60;w=60, "month";q=1000000',
    },
    {
      what: "a time that is no whole second",
      policies: [{ ...perMinute, windowMs: 1500 }],
      says: '"api";q=60',
    },
    {
      what: "a number that is too long for a header",
      policies: [{ ...perMinute, most: 1e18 }],
      says: '"api";q=999999999999999;w=60',
    },
    { what: "nothing", policies: [], says: "" },
  ])("for $what", ({ policies, says }) => {
    expect(describeAllowed(policies)).toBe(says);
  });
});

describe("the header that says what is left", () => {
  it.each<{ what: string; policy: Policy; says: string }>([
    {
      what: "the time until all of it is there again",
      policy: { ...perMinute, left: 10, fullAgainMs: 40_000 },
      says: '"api";a=10;w=40',
    },
    {
      what: "never more in less time than the limit allows",
      policy: { ...perMinute, left: 30, fullAgainMs: 2000 },
      says: '"api";a=30;w=30',
    },
    {
      what: "a large rest at the end of a month as if the month began",
      policy: { ...perMonth, left: 999_999, fullAgainMs: 1000 },
      says: '"month";a=999999;w=2678398',
    },
    {
      what: "at least one second",
      policy: { ...perMinute, left: 0, fullAgainMs: 4 },
      says: '"api";a=0;w=1',
    },
    { what: "nothing when the store gave no answer", policy: perMinute, says: "" },
  ])("$what", ({ policy, says }) => {
    expect(describeLeft([policy])).toBe(says);
  });

  it.each([
    { what: "with its time", retryAfterMs: 5000, says: '"api";a=0;w=5' },
    { what: "without one when there is none", retryAfterMs: undefined, says: '"api";a=0' },
  ])("beside a refusal $what", ({ retryAfterMs, says }) => {
    const refused = { ok: false, reason: "OVER_LIMIT", limits: {}, canRetry: true } as const;
    const time = retryAfterMs === undefined ? {} : { retryAfterMs };
    const policy = { ...perMinute, left: 0, fullAgainMs: 50_000 };
    expect(describeLeft([policy], { ...refused, ...time })).toBe(says);
  });
});
