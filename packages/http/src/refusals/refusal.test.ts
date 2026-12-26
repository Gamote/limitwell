import { LimitKind, Reason, type Refused } from "limitwell";
import { describe, expect, it } from "vitest";
import { describeProblem, describeRefusal } from "./refusal.js";

function refusedFor(reason: Reason, more: Partial<Refused> = {}): Refused {
  return { ok: false, reason, limit: "perUser", canRetry: true, limits: {}, ...more };
}

const RATE = { kind: LimitKind.RATE, countsUnit: false };
const FROM_A_NEWER_CORE = "SOMETHING_NEW" as string as Reason;
const SECOND = 1000;
const HOUR = 3_600_000;

describe("the answer to a refusal", () => {
  it.each([
    { reason: Reason.OVER_LIMIT, kind: LimitKind.RATE, status: 429, text: "Too many requests" },
    {
      reason: Reason.OVER_LIMIT,
      kind: LimitKind.QUOTA,
      status: 429,
      text: "The quota is used up",
    },
    {
      reason: Reason.OVER_LIMIT,
      kind: LimitKind.CONCURRENCY,
      status: 429,
      text: "Too many requests at the same time",
    },
    { reason: Reason.OVER_LIMIT, kind: LimitKind.FAILURES, status: 429, text: "Too many attempts" },
    {
      reason: Reason.TOO_MANY_WAITING,
      kind: LimitKind.RATE,
      status: 429,
      text: "Too many requests are waiting",
    },
    {
      reason: Reason.NEVER_FITS,
      kind: LimitKind.RATE,
      status: 413,
      text: "This request is larger than its limit",
    },
    {
      reason: Reason.BAD_COST,
      kind: LimitKind.RATE,
      status: 400,
      text: "The size of this request can't be used",
    },
    { reason: Reason.STORE_DOWN, kind: LimitKind.RATE, status: 503, text: "Try again later" },
    { reason: Reason.CLOSING, kind: undefined, status: 503, text: "The server is shutting down" },
    { reason: FROM_A_NEWER_CORE, kind: undefined, status: 429, text: "Too many requests" },
  ])("is $status for $reason at a limit of the kind $kind", ({ reason, kind, status, text }) => {
    expect(describeRefusal(refusedFor(reason), kind && { kind, countsUnit: false })).toEqual({
      status,
      sentence: text,
      about: { limit: "perUser", reason },
    });
  });

  it.each([LimitKind.RATE, LimitKind.QUOTA])(
    "doesn't speak of requests when a limit of the kind %s counts something else",
    (kind) => {
      const refused = refusedFor(Reason.OVER_LIMIT);
      expect(describeRefusal(refused, { kind, countsUnit: true })).toMatchObject({
        status: 429,
        sentence: "Not enough is left for this request",
      });
    },
  );

  it("is 403 at a limit that lets nobody through", () => {
    const limits = { perUser: { size: 0, left: 0 } };
    expect(describeRefusal(refusedFor(Reason.NEVER_FITS, { limits }), RATE)).toMatchObject({
      status: 403,
      sentence: "Not allowed",
    });
  });

  it.each([
    { ms: 1, words: "1 second" },
    { ms: 1005, words: "1 second" },
    { ms: 1020, words: "2 seconds" },
    { ms: 120 * SECOND, words: "120 seconds" },
    { ms: 121 * SECOND, words: "3 minutes" },
    { ms: 2 * HOUR, words: "120 minutes" },
    { ms: 2 * HOUR + SECOND, words: "3 hours" },
    { ms: 48 * HOUR, words: "48 hours" },
    { ms: 49 * HOUR, words: "3 days" },
  ])("says $words for $ms ms, and leaves the exact seconds to the header", ({ ms, words }) => {
    const told = refusedFor(Reason.OVER_LIMIT, { retryAfterMs: ms, retryAfterSeconds: 99 });
    expect(describeRefusal(told, RATE)).toMatchObject({
      retryAfter: 99,
      sentence: `Too many requests. Try again in ${words}`,
    });
  });

  it.each([
    { reason: Reason.OVER_LIMIT, status: 429, title: "Too Many Requests" },
    { reason: Reason.NEVER_FITS, status: 413, title: "Content Too Large" },
    { reason: Reason.STORE_DOWN, status: 503, title: "Service Unavailable" },
  ])(
    "is told in the standard format with the words that HTTP has for $status",
    ({ reason, status, title }) => {
      const answer = describeRefusal(refusedFor(reason), RATE);
      expect(describeProblem(answer)).toEqual({
        type: "about:blank",
        title,
        status,
        detail: answer.sentence,
        limit: "perUser",
        reason,
      });
    },
  );
});
