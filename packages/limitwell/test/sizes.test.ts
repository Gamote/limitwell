import { describe, expect, it } from "vitest";
import {
  Burst,
  concurrency,
  defineLimits,
  failures,
  type Limit,
  type Notice,
  rate,
} from "../src/index.ts";
import { MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";

moveTimeByHand();

/** What a limit named `it` holds for a caller. */
async function sizeAt(limit: Limit, who: unknown = "ada") {
  const notices: Notice[] = [];
  const limits = defineLimits({ it: limit }, { log: (notice) => void notices.push(notice) });
  const inspect = limits.inspect as (who: object) => Promise<{ it?: { size: number } }>;
  for (let i = 0; i < 2; i++) await inspect({ it: who });
  return { size: (await inspect({ it: who })).it?.size, notices };
}

const minute = { minutes: 1 };

describe("a size that is a function", () => {
  it("gets the caller, and may differ for each", async () => {
    const perTeam = rate((team: { id: string; seats: number }) => team.seats * 10, minute, {
      fallback: 1,
    });
    expect((await sizeAt(perTeam, { id: "a", seats: 5 })).size).toBe(50);
    expect((await sizeAt(perTeam, { id: "b", seats: 7 })).size).toBe(70);
  });

  const unusable: readonly (readonly [string, () => unknown])[] = [
    ["NaN", () => Number.NaN],
    ["nothing", () => undefined],
    ["text", () => "100"],
    ["a negative number", () => -1],
    ["infinity", () => Number.POSITIVE_INFINITY],
    ["a promise", async () => 100],
    [
      "a promise that rejects",
      async () => {
        throw new Error("no such team");
      },
    ],
    [
      "an error",
      () => {
        throw new Error("no such team");
      },
    ],
  ];
  it.each(unusable)("that gives %s leaves the fallback, and is reported once", async (_, size) => {
    const give = size as () => number;
    for (const limit of [
      rate(give, minute, { fallback: 3 }),
      failures(give, minute, { fallback: 3 }),
      concurrency(give, { fallback: 3 }),
    ]) {
      const { size: used, notices } = await sizeAt(limit);
      expect(used).toBe(3);
      expect(notices.map(({ code, limit: at }) => [code, at])).toEqual([["SIZE_UNUSABLE", "it"]]);
    }
  });

  it.each([
    [2.9, 2],
    [0.2, 1],
    [0, 0],
  ])("is rounded so that nobody who has a little is shut out: %f gives %i", async (given, used) => {
    expect((await sizeAt(rate(() => given, minute, { fallback: 9 }))).size).toBe(used);
  });

  it("that gives more than any limit can hold gives the most there is, and that is reported", async () => {
    const { size, notices } = await sizeAt(rate(() => 5e12, minute, { fallback: 3 }));
    expect(size).toBe(1e12);
    expect(notices.map(({ message }) => message)).toEqual([
      expect.stringContaining("The largest is 1,000,000,000,000"),
    ]);
  });

  it("that means no limit is told how to say so", async () => {
    const { notices } = await sizeAt(rate(() => Number.POSITIVE_INFINITY, minute, { fallback: 3 }));
    expect(notices[0]?.message).toContain("write `skip` for a caller who has no limit");
  });

  it("isn't asked about a caller without a name, who gets the fallback and is reported once", async () => {
    const asked: unknown[] = [];
    const give = (who: unknown) => asked.push(who) + 100;
    const { size, notices } = await sizeAt(rate(give, minute, { fallback: 3 }), null);
    expect(size).toBe(3);
    expect(asked).toEqual([]);
    expect(notices.map(({ code }) => code)).toEqual(["CALLER_MISSING"]);
    // Nobody is there who could have a plan.
    const plans = await sizeAt(rate({ free: 3, paid: 5 }, minute), null);
    expect(plans.notices.map(({ code }) => code)).toEqual(["CALLER_MISSING"]);
  });
});

it("that is more than any limit can hold is refused when the limits are defined", () => {
  expect(() => rate(Number.MAX_SAFE_INTEGER, minute)).toThrow("The largest is 1,000,000,000,000");
  expect(() => rate({ free: 1, large: 5e12 }, minute)).toThrow("Count in something larger");
});

it("that changes a little keeps what was counted", async () => {
  let size = 100;
  const limits = defineLimits({ calls: rate(() => size, minute, { fallback: 1 }) });
  void (await limits.take({ calls: "ada" })).ok;
  size = 120;
  expect((await limits.inspect({ calls: "ada" })).calls).toMatchObject({ size: 120, left: 119 });
});

it.each([
  { size: 127, laterMs: 0 },
  { size: 128, laterMs: MINUTE / 120 - 1 },
])(
  "of $size counts a request for its period and up to $laterMs ms longer",
  async ({ size, laterMs }) => {
    const limits = defineLimits({ calls: rate(size, minute) });
    const isLetIn = async () => (await limits.take({ calls: "ada" })).ok;
    // Just after a moment at which requests are kept as one: from there it is the longest until the next.
    await pass(1);
    for (let i = 0; i < size; i++) expect(await isLetIn()).toBe(true);
    await pass(MINUTE + laterMs - 1);
    expect(await isLetIn()).toBe(false);
    await pass(1);
    expect(await isLetIn()).toBe(true);
  },
);

describe("a size for each plan", () => {
  const byPlan = rate({ suspended: 0, free: 10, paid: 100 }, minute);

  it.each([
    [{ id: "ada", plan: "paid" }, 100],
    [{ id: "ada", plan: "suspended" }, 0],
  ])("holds for a caller of that plan: %j", async (who, size) => {
    expect(await sizeAt(byPlan, who)).toEqual({ size, notices: [] });
  });

  it.each([
    [{ id: "ada", plan: "gold" }, 'there is no plan "gold"'],
    [{ id: "ada" }, "no plan was given"],
    ["ada", "no plan was given"],
    [{ id: "ada", plan: "toString" }, 'there is no plan "toString"'],
  ])(
    "is the smallest one above 0 for a caller without a known plan, and that is reported: %j",
    async (who, why) => {
      const { size, notices } = await sizeAt(byPlan, who);
      expect(size).toBe(10);
      expect(notices.map(({ code }) => code)).toEqual(["SIZE_UNUSABLE"]);
      expect(notices[0]?.message).toContain(
        `${why}, so the smallest one holds, 10. The plans are suspended, free, paid`,
      );
    },
  );
});

describe("a burst", () => {
  it("lets nobody through at a limit of 0", async () => {
    const size = { blocked: 0, paid: 10 };
    const limits = defineLimits({ calls: rate(size, minute, { burst: { blocked: 5, paid: 5 } }) });
    expect((await limits.take({ calls: { id: "ada", plan: "blocked" } })).ok).toBe(false);
    expect((await limits.take({ calls: { id: "ada", plan: "paid" } })).ok).toBe(true);
  });

  it.each([
    ["the whole limit", Burst.WHOLE_LIMIT, 60],
    ["a number", 5, 5],
    ["a function", () => 7.5, 7],
    ["a function that gives 0", () => 0, 1],
    ["a function that gives nothing", () => undefined as unknown as number, 60],
  ])("that is %s says how much passes at once", async (_, burst, atOnce) => {
    const limits = defineLimits(
      { perUser: rate(() => 60, minute, { burst, fallback: 1 }) },
      { log: () => undefined },
    );
    let passed = 0;
    while ((await limits.take({ perUser: "ada" })).ok) passed++;
    expect(passed).toBe(atOnce);
  });

  it.each([
    { size: 1500, periodMs: SECOND, burst: 2 },
    { size: 7, periodMs: 3 * SECOND, burst: 2 },
    { size: 1, periodMs: 10 * MINUTE, burst: 1 },
  ])(
    "of $burst refuses nobody who asks as fast as allowed: $size in $periodMs ms",
    async ({ size, periodMs, burst }) => {
      const limits = defineLimits({ calls: rate(size, { milliseconds: periodMs }, { burst }) });
      const from = performance.now();
      const answers: boolean[] = [];
      for (let i = 0; i < 60; i++) {
        // A clock of whole milliseconds is late by a part of one.
        await pass(from + Math.ceil((i * periodMs) / size) - performance.now());
        answers.push((await limits.take({ calls: "ada" })).ok);
      }
      expect(answers.indexOf(false)).toBe(-1);
    },
  );
});
