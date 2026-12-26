import { Redis } from "ioredis";
import type { StoreLimit } from "limitwell/store";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bothRates,
  exactFailures,
  exactRate,
  longQuota,
  openWork,
  rateAtPace,
} from "../../limitwell/src/stores/suite/limits.ts";
import type { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS } from "../../limitwell/src/stores/suite/time.ts";
import { redis } from "../src/index.ts";
import { CHECK } from "../src/scripts/check.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";
import {
  isLargeCheck,
  isShortCheck,
  openBoth,
  type StandingClock,
  withoutMarks,
} from "./short-script.ts";

const MINUTE_MS = 60_000;
const START = 1_800_000_000_000;

const pace = (changes = {}) => rateAtPace(10, HOUR_MS, { key: "x", ...changes });
const exact = (changes = {}) => exactRate(10, HOUR_MS, { key: "x", ...changes });
/** So large that requests are kept in groups. */
const large = (changes = {}) => exactRate(200, HOUR_MS, { key: "x", groupMs: 30_000, ...changes });
const open = (changes = {}) => openWork(10, { key: "x", ...changes });
/** Each has room, and would be counted at once. */
const beside = [
  rateAtPace(10, HOUR_MS, { key: "pace-beside" }),
  exactRate(10, HOUR_MS, { key: "exact-beside" }),
  exactRate(200, HOUR_MS, { key: "large-beside", groupMs: 30_000 }),
  openWork(10, { key: "open-beside" }),
];
const full = exactRate(1, 2 * HOUR_MS, { key: "full" });

interface Finding {
  readonly what: string;
  /** What the request asks at this limit. */
  readonly limit: StoreLimit;
  readonly prepare: (process: StoreProcess) => Promise<unknown>;
  /** What the clock says at the request, from the start of the test. */
  readonly atMs: number;
  readonly admitted: boolean;
}

/** All that only the large script has a rule for. The short one has read the other limits by then, or not yet. */
const findings: readonly Finding[] = [
  ...[
    ...bothRates(10, HOUR_MS, { key: "x" }),
    { what: "a large rate that counts exactly", limit: large() },
  ].flatMap(({ what, limit }) => [
    {
      what: `a caller who is paused, at ${what}`,
      limit,
      prepare: (process: StoreProcess) => process.pause(limit, 1000),
      atMs: 500,
      admitted: false,
    },
    {
      what: `a caller whose pause is just over, at ${what}`,
      limit,
      prepare: (process: StoreProcess) => process.pause(limit, 1000),
      atMs: 1500,
      admitted: true,
    },
    {
      what: `a clock that went back, at ${what}`,
      limit,
      prepare: (process: StoreProcess) => process.check(limit),
      atMs: -MINUTE_MS,
      admitted: true,
    },
  ]),
  {
    what: "a clock that went back, at open work",
    limit: open(),
    prepare: (process) => process.check(open()),
    atMs: -MINUTE_MS,
    admitted: true,
  },
  {
    what: "a pace that has changed",
    limit: { ...pace(), microsecondsPerUnit: 60_000_000 },
    prepare: (process) => process.check(pace()),
    atMs: 0,
    admitted: true,
  },
  {
    what: "more used than allowed, since it cost more",
    limit: exact(),
    prepare: async (process) => process.finish(await process.check(exact()), 15),
    atMs: 0,
    admitted: false,
  },
  {
    what: "more used than allowed of a large rate",
    limit: large(),
    prepare: async (process) => process.finish(await process.check(large()), 220),
    atMs: 0,
    admitted: false,
  },
  {
    what: "a count that was written for a size whose numbers are longer",
    limit: large(),
    prepare: (process) => process.check({ ...large(), size: 300 }),
    atMs: 0,
    admitted: true,
  },
  {
    what: "somebody who waits on another server",
    limit: { ...open(), waitedMs: 0 },
    prepare: (process) => process.inspect({ ...open(), waitedMs: 900 }),
    atMs: 100,
    admitted: true,
  },
  {
    what: "work that nobody has ended in time",
    limit: open(),
    prepare: (process) => process.check(open(), 1000),
    atMs: 1000,
    admitted: true,
  },
];

describe.each(programs)("which script decides in $name", (program) => {
  let server: RedisServer;
  let client: Redis;
  beforeAll(async () => {
    server = await startServer(program);
    client = new Redis(server.socket);
  });
  afterAll(async () => {
    client.disconnect();
    await server.close();
  });

  /** Every change that a script has made since the server started, also of how long a key lives. */
  const countChanges = async () => {
    const [, changes] = /rdb_changes_since_last_save:(\d+)/.exec(await client.info()) ?? [];
    return Number(changes);
  };
  /** Each script is told the time by one, and nothing else is written. */
  const CLOCK_IS_SET = 1;

  let clock: StandingClock;
  let both: ReturnType<typeof openBoth>;
  let ours: StoreProcess;
  /** The scripts that ours has sent for its checks since it was emptied. */
  const sent: string[] = [];
  /** The texts of the short one among them. */
  const texts = new Set<string>();
  /** What a request to the large script does instead of being sent. */
  let insteadOfLarge: (() => never) | undefined;
  beforeEach(() => {
    clock = { now: START };
    both = openBoth(client, clock);
    insteadOfLarge = undefined;
    ours = both.openProcess(
      redis(
        async (command) => {
          const [name = "", script = ""] = command;
          const isLarge = isLargeCheck(script);
          if (name === "eval" && (isShortCheck(script) || isLarge)) {
            sent.push(isLarge ? "large" : "short");
            if (isLarge) insteadOfLarge?.();
            else texts.add(script);
          }
          return both.send(command);
        },
        { app: both.app },
      ),
    );
    sent.length = 0;
    texts.clear();
  });

  const eight = Array.from({ length: 8 }, (_, i) => exactRate(5, HOUR_MS, { key: `exact-${i}` }));
  it.each([
    { what: "a rate that counts exactly", limits: [exact()], script: "short" },
    { what: "a large rate that counts exactly", limits: [large()], script: "short" },
    { what: "a rate at a pace", limits: [pace()], script: "short" },
    { what: "open work", limits: [open()], script: "short" },
    { what: "open work that may wait", limits: [{ ...open(), waitedMs: 0 }], script: "short" },
    { what: "open work that has waited", limits: [{ ...open(), waitedMs: 1 }], script: "large" },
    { what: "all four", limits: beside, script: "short" },
    { what: "eight limits", limits: eight, script: "short" },
    { what: "nine limits", limits: [...eight, exact()], script: "large" },
    {
      what: "thirty limits",
      limits: Array.from({ length: 30 }, (_, i) => exact({ key: `${i}` })),
      script: "large",
    },
    { what: "a cost", limits: [...beside, exact({ units: 2 })], script: "large" },
    { what: "a cost of 0", limits: [...beside, pace({ units: 0 })], script: "large" },
    {
      what: "a limit that only watches",
      limits: [...beside, pace({ enforced: false })],
      script: "large",
    },
    {
      what: "a limit that callers wait for",
      limits: [...beside, exact({ tellFrees: true })],
      script: "large",
    },
    {
      what: "a block",
      limits: [...beside, exact({ block: { firstMs: HOUR_MS, mostMs: HOUR_MS } })],
      script: "large",
    },
    { what: "a quota", limits: [...beside, longQuota(5)], script: "large" },
    { what: "failures", limits: [...beside, exactFailures(5, HOUR_MS)], script: "large" },
    { what: "a rate over a thousand years", limits: [rateAtPace(5, 1e14)], script: "large" },
  ])("the $script one: $what", async ({ limits, script }) => {
    const { admitted } = await ours.check(limits);
    expect({ admitted, sent }).toEqual({ admitted: true, sent: [script] });
  });

  describe.each(findings)("$what", ({ limit, prepare, atMs, admitted }) => {
    it.each([
      { title: "behind the other limits", limits: [...beside, limit] },
      { title: "before them", limits: [limit, ...beside] },
    ])("is left to the large one, and nothing is written before: $title", async ({ limits }) => {
      for (const process of [ours, both.large]) {
        clock.now = START;
        await prepare(process);
      }
      clock.now = START + atMs;
      const before = await countChanges();
      insteadOfLarge = () => {
        throw new Error("held back");
      };
      sent.length = 0;
      await expect(ours.check(limits)).rejects.toThrow("held back");
      expect(sent).toEqual(["short", "large"]);
      expect((await countChanges()) - before).toBe(CLOCK_IS_SET);

      insteadOfLarge = undefined;
      const [answer, expected] = [await ours.check(limits), await both.large.check(limits)];
      expect(answer.admitted).toBe(admitted);
      expect(withoutMarks(answer)).toEqual(withoutMarks(expected));
      expect(await ours.inspectAll(limits)).toEqual(await both.large.inspectAll(limits));
      for (const other of beside)
        expect(await ours.left(other), other.key).toBe(other.size - (admitted ? 1 : 0));
    });
  });

  it("the short one, however many charges are over and there is no room elsewhere", async () => {
    const small = exact({ key: "small", size: 100 });
    for (const process of [ours, both.large]) {
      clock.now = START;
      await process.check(full);
      for (let i = 0; i < 100; i++) {
        await process.check([small, large()]);
        clock.now += 30_000;
      }
    }
    // Some are over, then nearly all, and then all of them.
    for (const atMs of [HOUR_MS + 100, HOUR_MS + 98.5 * 30_000, 1.9 * HOUR_MS]) {
      clock.now = START + atMs;
      sent.length = 0;
      const asked = [full, small, large()];
      const [answer, expected] = [await ours.check(asked), await both.large.check(asked)];
      expect(withoutMarks(answer)).toEqual(withoutMarks(expected));
      expect({ admitted: answer.admitted, sent }).toEqual({ admitted: false, sent: ["short"] });
    }
  });

  it("the same limit is told to be full, wherever it stands in the request", async () => {
    const limits = [open({ size: 1 }), exact({ key: "e", size: 1 }), pace({ key: "p", burst: 1 })];
    const small = limits.map((limit) => ({ ...limit, size: 1 }));
    const [one, two, three] = small as [StoreLimit, StoreLimit, StoreLimit];
    for (const process of [ours, both.large]) await process.check(small);
    for (const asked of [small, [three, one, two], [two, three, one], [three, two, one]]) {
      const [answer, expected] = [await ours.check(asked), await both.large.check(asked)];
      expect(withoutMarks(answer)).toEqual(withoutMarks(expected));
      expect(answer.limits.map(({ room }) => room)).toEqual([false, false, false]);
    }
    expect(sent).not.toContain("large");
  });

  it("the short one tells how long it lasts, however much a request has cost", async () => {
    const limit = rateAtPace(10, 24 * HOUR_MS);
    for (const cost of [11, 2e6, 1e9]) {
      for (const process of [ours, both.large])
        await process.finish(await process.check({ ...limit, key: `${cost}` }), cost);
      sent.length = 0;
      const asked = { ...limit, key: `${cost}` };
      const [answer, expected] = [await ours.check(asked), await both.large.check(asked)];
      expect(withoutMarks(answer)).toEqual(withoutMarks(expected));
      expect(answer.first.fullAgainMs).toBe((cost * 24 * HOUR_MS) / 10);
      expect(sent).toEqual(["short"]);
    }
  });

  it("the large one tells how long it lasts when that is longer than a client can read", async () => {
    const limit = rateAtPace(1, 366 * 24 * HOUR_MS);
    for (const process of [ours, both.large])
      await process.finish(await process.check(limit), 1e12);
    sent.length = 0;
    const [answer, expected] = [await ours.check(limit), await both.large.check(limit)];
    expect(withoutMarks(answer)).toEqual(withoutMarks(expected));
    expect(answer.first.fullAgainMs).toBeGreaterThan(3e22);
    expect(sent).toEqual(["short", "large"]);
  });

  it("neither, when the caller has left after the short one had no answer", async () => {
    const giveUp = new AbortController();
    const leaves = redis(
      async (command) => {
        const answer = await both.send(command);
        if (isShortCheck(command[1] ?? "")) giveUp.abort();
        return answer;
      },
      { app: both.app },
    );
    await ours.pause(exact(), 1000);
    clock.now += 1500;
    const own = { ...exact(), key: "test:x" };
    const before = await countChanges();
    const check = { process: "p", number: 1, limits: [own], placeLastsMs: 1000 };
    await expect(leaves.check(check, giveUp)).rejects.toThrow("Nobody waits");
    expect((await countChanges()) - before).toBe(CLOCK_IS_SET);
  });

  it("every text of the short one, whatever the order of the limits", async () => {
    const kinds = [
      (size: number, _: number, key: string) => openWork(size, { key }),
      (size: number, periodMs: number, key: string) => rateAtPace(size, periodMs, { key }),
      (size: number, periodMs: number, key: string) => exactRate(size, periodMs, { key }),
      // In groups, although it is small, so that it can be the full one as well.
      (size: number, periodMs: number, key: string) =>
        exactRate(size, periodMs, { key, groupMs: periodMs / 120 }),
    ];
    const ask = async (...counts: readonly number[]) => {
      const asked = kinds.flatMap((kind, i) => Array.from({ length: counts[i] ?? 0 }, () => kind));
      // Two get in. Each time another limit is the full one then, and no two of the others are answered alike.
      const full = texts.size % asked.length;
      const limits = asked.map((create, i) =>
        create(i === full ? 2 : 3 + i, (1 + i) * HOUR_MS, `${counts}-${i}`),
      );
      const reversed = limits.toReversed();
      for (const [i, inThisOrder] of [limits, reversed, limits, reversed].entries()) {
        const answer = await ours.check(inThisOrder);
        const expected = await both.large.check(inThisOrder);
        expect(answer.admitted, `${counts}, request ${i}`).toBe(i < 2);
        expect(withoutMarks(answer), `${counts}, request ${i}`).toEqual(withoutMarks(expected));
      }
    };
    for (let open = 0; open <= 8; open++)
      for (let paces = 0; open + paces <= 8; paces++)
        for (let exacts = 0; open + paces + exacts <= 8; exacts++)
          for (let groups = 0; open + paces + exacts + groups <= 8; groups++)
            if (open + paces + exacts + groups > 0) await ask(open, paces, exacts, groups);
    expect(texts.size).toBe(494);
    expect(sent).not.toContain("large");
  });

  it("knows the large script by its text", () => {
    expect(isLargeCheck(CHECK([exact()]))).toBe(true);
    expect(isShortCheck(CHECK([exact()]))).toBe(false);
  });
});
