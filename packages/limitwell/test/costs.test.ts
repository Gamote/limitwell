import { describe, expect, it } from "vitest";
import { adapterOf } from "../src/adapter.ts";
import { concurrency, defineLimits, everyone, type Notice, OverLimit, rate } from "../src/index.ts";
import { MINUTE, moveTimeByHand, pass } from "./moved-time.ts";

moveTimeByHand();

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function openTokens(overLimit: OverLimit = OverLimit.REFUSE) {
  const notices: Notice[] = [];
  const limits = defineLimits(
    {
      tokens: rate(1000, { minutes: 1 }, { counts: "tokens", overLimit }),
      calls: rate(100, { minutes: 1 }),
      open: concurrency(5),
    },
    { log: (notice) => void notices.push(notice) },
  );
  const left = async () => (await limits.inspect({ tokens: "ada" })).tokens?.left;
  const start = async (tokens: number) => {
    const held = await limits.hold({ tokens: "ada" }, { cost: { tokens } });
    if (!held.ok) throw new Error("There was room");
    return held;
  };
  return { limits, left, start, notices };
}

describe("a cost", () => {
  it.each([
    ["NaN", Number.NaN],
    ["undefined", undefined],
    ["null", null],
    ["-1", -1],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["the text 5", "5"],
    ["an empty text", ""],
    ["an object", {}],
  ])("that is %s refuses the request and counts nowhere, and is reported", async (_, cost) => {
    const { limits, left, notices } = openTokens();
    const who = { calls: "ada", tokens: "ada" };
    expect(await limits.take(who, { cost: { tokens: cost as number } })).toEqual({
      ok: false,
      reason: "BAD_COST",
      limit: "tokens",
      canRetry: false,
      limits: {},
    });
    expect(await left()).toBe(1000);
    expect((await limits.inspect({ calls: "ada" })).calls?.left).toBe(100);
    expect(notices.map(({ code, limit }) => [code, limit])).toEqual([["COST_UNUSABLE", "tokens"]]);
  });

  it("that is text is reported with what to do about it", async () => {
    const { limits, notices } = openTokens();
    void (await limits.take({ tokens: "ada" }, { cost: { tokens: "5" as never } })).ok;
    expect(notices[0]?.message).toContain("turn it into a number first");
  });

  const nested = Array.from({ length: 6000 }).reduce<unknown>((inside) => [inside], 1);
  it.each([
    ["an object that can't be turned into text", JSON.parse('{"toString":1}')],
    ["thousands of lists in each other", nested],
    ["a list with a million entries", new Array(1e6).fill(1)],
    ["a very long text", "9".repeat(1e6)],
  ])("that is %s refuses the request too, in a short sentence", async (_, tokens) => {
    const { limits, notices, start, left } = openTokens();
    const answer = await limits.take({ tokens: "ada" }, { cost: { tokens } });
    expect(answer).toMatchObject({ ok: false, reason: "BAD_COST" });
    expect(notices[0]?.message.length).toBeLessThan(300);
    const held = await start(40);
    held.setCost({ tokens });
    await held.end();
    expect(await left()).toBe(960);
  });

  it.each([
    [1e12 + 1, "1,000,000,000,001"],
    [1e13, "10,000,000,000,000"],
    [Number.MAX_SAFE_INTEGER, "9,007,199,254,740,991"],
    [1e300, "1e+300"],
  ])(
    "of %d is larger than any limit can be, so it never fits, and is told as it is",
    async (bytes, told) => {
      const messages: string[] = [];
      const costs: (number | undefined)[] = [];
      const limits = defineLimits(
        { bytes: rate(1e12, { days: 1 }, { counts: "bytes" }) },
        {
          log: ({ message }) => void messages.push(message),
          observe: [{ decision: (decision) => costs.push(decision.limits[0]?.cost) }],
        },
      );
      const answer = await limits.take({ bytes: "ada" }, { cost: { bytes } });
      expect(answer).toMatchObject({ ok: false, reason: "NEVER_FITS" });
      expect(costs).toEqual([bytes]);
      expect(messages).toEqual([
        expect.stringContaining(
          `costs ${told}, and the limit never holds more than 1,000,000,000,000`,
        ),
      ]);
      expect((await limits.take({ bytes: "ada" }, { cost: { bytes: 1e12 } })).ok).toBe(true);
    },
  );

  it("that can't be used refuses nobody at a limit that only watches", async () => {
    const { limits, left } = openTokens(OverLimit.LOG_ONLY);
    const answer = await limits.take(
      { tokens: "ada", calls: "ada" },
      { cost: { tokens: Number.NaN } },
    );
    expect(answer).toMatchObject({ ok: true, limits: { calls: { left: 99 } } });
    expect(await left()).toBe(1000);
  });

  it.each([
    [0, 1],
    [0.1, 1],
    [1.1, 2],
    [7, 7],
  ])("of %f counts as %i, so that no estimate passes for nothing", async (cost, counted) => {
    const { limits, left } = openTokens();
    void (await limits.take({ tokens: "ada" }, { cost: { tokens: cost } })).ok;
    expect(await left()).toBe(1000 - counted);
  });

  it("that is missing counts as 1, and is reported", async () => {
    const { limits, left, notices } = openTokens();
    const take = limits.take as (who: object) => Promise<{ ok: boolean }>;
    expect((await take({ tokens: "ada" })).ok).toBe(true);
    expect(await left()).toBe(999);
    expect(notices.map(({ code }) => code)).toEqual(["COST_UNUSABLE"]);
  });

  it("is missing also when the unit is called like something that every object has", async () => {
    const codes: string[] = [];
    const limits = defineLimits(
      { odd: rate(10, { minutes: 1 }, { counts: "toString" }) },
      { log: ({ code }) => void codes.push(code) },
    );
    expect(
      (
        await (limits.take as (who: object, options: object) => Promise<{ ok: boolean }>)(
          { odd: "ada" },
          { cost: {} },
        )
      ).ok,
    ).toBe(true);
    expect((await limits.inspect({ odd: "ada" })).odd?.left).toBe(9);
    expect(codes).toEqual(["COST_UNUSABLE"]);
  });

  it("is the same for each limit that counts this unit", async () => {
    const limits = defineLimits({
      each: rate(1000, { minutes: 1 }, { counts: "tokens" }),
      all: rate(5000, { minutes: 1 }, { counts: "tokens" }),
      open: concurrency(300, { counts: "tokens" }),
    });
    const who = { each: "ada", all: everyone, open: "ada" };
    void (await limits.run(who, (held) => held.setCost({ tokens: 50 }), { cost: { tokens: 200 } }))
      .ok;
    expect(await limits.inspect(who)).toMatchObject({
      each: { left: 950 },
      all: { left: 4950 },
      open: { left: 300 },
    });
  });
});

describe("the real cost", () => {
  it("counts instead of the estimate, rounded up, also beyond the limit, and the last one wins", async () => {
    const { left, start } = openTokens();
    const cheaper = await start(400);
    cheaper.setCost({ tokens: 900 });
    cheaper.setCost({ tokens: 99.5 });
    expect(await left()).toBe(600);
    await cheaper.end();
    expect(await left()).toBe(900);
    const dearer = await start(100);
    dearer.setCost({ tokens: 5000 });
    await dearer.end();
    expect(await left()).toBe(0);
  });

  it("counts at once when it is told after the end, up and down, and the last one wins", async () => {
    const { left, start } = openTokens();
    const work = await start(400);
    await work.end();
    for (const tokens of [100, 700, 50, 300]) {
      work.setCost({ tokens });
      await pass(0);
      expect(await left()).toBe(1000 - tokens);
    }
    for (const tokens of [900, 10]) work.setCost({ tokens });
    await pass(0);
    expect(await left()).toBe(990);
  });

  it("is the estimate when nobody tells another, also when the work throws or its caller leaves", async () => {
    const { limits, left } = openTokens();
    const work = () => {
      throw new Error("from the work");
    };
    await expect(limits.run({ tokens: "ada" }, work, { cost: { tokens: 400 } })).rejects.toThrow(
      "from the work",
    );
    expect(await left()).toBe(600);
    const leaves = new AbortController();
    const held = await limits.hold(
      { tokens: "ada" },
      { cost: { tokens: 400 }, signal: leaves.signal },
    );
    leaves.abort();
    if (held.ok) await held.end();
    expect(await left()).toBe(200);
  });

  it("changes nothing when the work was never started", async () => {
    const { limits, left } = openTokens();
    const held = await adapterOf(limits).hold(
      { tokens: "ada" },
      { cost: { tokens: 400 }, signal: new AbortController().signal, route: "GET /" },
    );
    if (!held.ok) throw new Error("There was room");
    await held.cancel();
    expect(await left()).toBe(1000);
    held.setCost({ tokens: 500 });
    await pass(0);
    expect(await left()).toBe(1000);
  });

  it("can be nothing, and is given back only for as long as it still counts", async () => {
    const { left, start } = openTokens();
    const free = await start(1000);
    free.setCost({ tokens: 0 });
    await free.end();
    expect(await left()).toBe(1000);
    const late = await start(600);
    await pass(MINUTE + 1);
    await start(300);
    late.setCost({ tokens: 0 });
    await late.end();
    expect(await left()).toBe(700);
  });

  it.each([
    { estimate: 1000, real: 3000, workMs: 0 },
    { estimate: 1, real: 1000, workMs: 0 },
    { estimate: 1000, real: 3000, workMs: 1.25 * MINUTE },
  ])(
    "beyond the limit is paid back, so no more gets through in the long run: $real for $estimate, after $workMs ms",
    async ({ estimate, real, workMs }) => {
      const limits = defineLimits({ tokens: rate(10_000, { minutes: 1 }, { counts: "tokens" }) });
      const end = performance.now() + 100 * MINUTE;
      let used = 0;
      const askAgainAndAgain = async () => {
        while (performance.now() < end) {
          const held = await limits.hold({ tokens: "ada" }, { cost: { tokens: estimate } });
          if (held.ok)
            void wait(workMs).then(() => {
              used += real;
              held.setCost({ tokens: real });
              return held.end();
            });
          await wait(held.ok ? 0 : (held.retryAfterMs ?? 1));
        }
      };
      void askAgainAndAgain();
      await pass(100 * MINUTE);
      expect(used / 100).toBeLessThan(10_200);
      expect(used / 100).toBeGreaterThan(9_000);
    },
  );

  it.each([
    ["no number", { tokens: "9" }],
    ["NaN", { tokens: Number.NaN }],
    ["-1", { tokens: -1 }],
    ["infinity", { tokens: Number.POSITIVE_INFINITY }],
    ["a unit that no limit counts", { tokenz: 9 }],
  ])("that is %s leaves the estimate, and is reported", async (_, cost) => {
    const { left, start, notices } = openTokens();
    const work = await start(400);
    work.setCost(cost as object);
    await work.end();
    expect(await left()).toBe(600);
    expect(notices.map(({ code }) => code)).toEqual(["COST_UNUSABLE"]);
  });

  it.each([
    ["812", 812],
    ["0", 0],
    ['"812"', "812"],
    ["null", null],
    ["undefined", undefined],
    ["a list", [812]],
    ["a promise", Promise.resolve({ tokens: 812 })],
  ])("that names no unit leaves what was known, and is reported: %s", async (shown, cost) => {
    const { left, start, notices } = openTokens();
    const work = await start(400);
    work.setCost(cost as object);
    await work.end();
    expect(await left()).toBe(600);
    work.setCost({ tokens: 300 });
    work.setCost(cost as object);
    await pass(0);
    expect(await left()).toBe(700);
    const says = `limitwell COST_UNUSABLE: setCost was given ${shown}, which names no unit, so nothing was corrected. Write the unit beside the number, such as { tokens: 812 }`;
    expect(notices).toMatchObject([{ code: "COST_UNUSABLE", message: says }]);
  });

  it("is reported too where no limit counts a unit", async () => {
    const { limits, notices } = openTokens();
    void (await limits.run({ calls: "ada" }, ({ setCost }) => setCost(812 as never))).ok;
    expect(notices).toMatchObject([
      {
        code: "COST_UNUSABLE",
        message:
          "limitwell COST_UNUSABLE: setCost was given 812, and none of these limits counts a unit, so nothing was corrected",
      },
    ]);
  });
});
