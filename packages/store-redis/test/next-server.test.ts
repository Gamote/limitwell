import { Redis } from "ioredis";
import { concurrency, defineLimits } from "limitwell";
import type { StoreLimit } from "limitwell/store";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { exactRate, longQuota, openWork } from "../../limitwell/src/stores/suite/limits.ts";
import { type Checked, StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { randomFrom } from "../../limitwell/test/random-from.ts";
import { redis } from "../src/index.ts";
import { newApp } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";
import {
  isLargeCheck,
  isShortCheck,
  type Send,
  type StandingClock,
  sendWithStandingClock,
} from "./short-script.ts";

const START = 1_800_000_000_000;
/** A set in which nobody has a place ends by the clock of Redis, which runs. So here it lives so many times as long. */
const LONGER = 1000;
/** For how long a server stays next after its last look. */
const TURN_MS = 600;
const SECOND_MS = 1000;

const LIFE_WITHOUT_PLACES = /('PEXPIRE', (?:limit\.placesKey|places), )(\d+)/g;

const work = openWork(1, { key: "work" });
const usedUp = exactRate(1, HOUR_MS, { key: "used-up" });

describe.each(programs)("which server is next in $name", (program) => {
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

  let app: string;
  let clock: StandingClock;
  /** The commands of all servers since it was emptied. */
  const sent: string[][] = [];
  beforeEach(() => {
    app = newApp();
    clock = { now: START };
    sent.length = 0;
  });

  const openServer = () => {
    const send = sendWithStandingClock(client, clock);
    const sendSlower: Send = (command) => {
      sent.push(command);
      const longer = (_: string, start: string, ms: string) => `${start}${Number(ms) * LONGER}`;
      return send(command.map((text) => text.replace(LIFE_WITHOUT_PLACES, longer)));
    };
    const shown = Object.defineProperty(sendSlower, "stream", { get: () => client.stream });
    return new StoreProcess(redis(shown, { app }), "test", new TestClock());
  };
  const openServers = () => [openServer(), openServer(), openServer()] as const;

  const pass = (ms: number) => {
    clock.now += ms;
  };
  const placesKey = () => `{${app}}:1:test:work:places`;
  const readSet = async () => {
    const key = placesKey();
    const members = await client.zrange(key, 0, -1);
    return {
      members,
      turns: members.filter((one) => one.startsWith("next:")),
      lives: await client.pttl(key),
    };
  };
  const waits = (waitedMs: number, limit: StoreLimit = work): StoreLimit => ({
    ...limit,
    waitedMs,
  });
  const isNew = waits(0);

  it("is the one whose first has waited longest, and everybody else finds no room", async () => {
    const [busy, one, other] = openServers();
    const running = await busy.check(isNew);
    await other.inspect(waits(3000));
    await one.inspect(waits(5000));
    await busy.finish(running);
    for (const [who, limit] of [
      [busy, isNew],
      [other, waits(3000)],
    ] as const) {
      expect(await who.check(limit)).toMatchObject({
        admitted: false,
        first: { room: false, left: 0, charged: false },
      });
      expect(await who.inspect(limit)).toMatchObject({ room: false, left: 0 });
    }
    expect((await one.check(waits(5000))).admitted).toBe(true);
  });

  it.each([
    [0, true],
    [999, true],
    [1001, false],
  ])("goes first only when it has waited a second longer: by %i ms", async (longer, isAdmitted) => {
    const [one, other] = openServers();
    await one.inspect(waits(3000 + longer));
    expect((await other.check(waits(3000))).admitted).toBe(isAdmitted);
  });

  it.each([
    { what: "it needs more than is free yet", open: 2, needs: 3, units: 1, isAdmitted: false },
    { what: "there is room for both", open: 2, needs: 1, units: 1, isAdmitted: true },
    { what: "there is room for one of them", open: 2, needs: 2, units: 1, isAdmitted: false },
    { what: "there is room for one large one", open: 1, needs: 2, units: 2, isAdmitted: false },
    { what: "all are free, for one large one", open: 0, needs: 3, units: 2, isAdmitted: false },
  ])("keeps others back only from what it needs itself: $what", async (row) => {
    const { open, needs, units, isAdmitted } = row;
    const [busy, one, other] = openServers();
    const limit = openWork(4, { key: "work" });
    for (let i = 0; i < open; i++) await busy.check(waits(0, limit));
    await one.inspect(waits(5000, { ...limit, units: needs }));
    expect((await other.check(waits(0, { ...limit, units }))).admitted).toBe(isAdmitted);
  });

  it("keeps back nobody of its own, since they have a line there", async () => {
    const [one] = openServers();
    await one.inspect(waits(5000));
    expect(await one.inspect(isNew)).toMatchObject({ room: true, left: 1 });
    expect((await one.check(isNew)).admitted).toBe(true);
  });

  it("is another one as soon as a limit that is used up has refused it", async () => {
    const [busy, one, other] = openServers();
    await busy.check(usedUp);
    await one.inspect(waits(5000));
    expect((await other.check(isNew)).admitted).toBe(false);
    const { admitted, limits } = await one.check([waits(5000), usedUp]);
    expect({ admitted, rooms: limits.map(({ room }) => room) }).toEqual({
      admitted: false,
      rooms: [true, false],
    });
    expect((await other.check(isNew)).admitted).toBe(true);
  });

  it.each([
    { what: "alone", beside: [] },
    // Then the large script ends the work.
    { what: "beside a rate", beside: [exactRate(9, HOUR_MS)] },
  ])(
    "stays the same when it is refused for want of a place, and is free once it got in: $what",
    async ({ beside }) => {
      const [busy, one, other] = openServers();
      const running = await busy.check([isNew, ...beside]);
      await one.inspect(waits(5000));
      expect((await one.check([waits(5000), ...beside])).admitted).toBe(false);
      await busy.finish(running);
      expect((await other.check([isNew, ...beside])).admitted).toBe(false);
      await one.finish(await one.check([waits(5000), ...beside]));
      pass(TURN_MS);
      const last = await other.check([isNew, ...beside]);
      expect(last.admitted).toBe(true);
      await other.finish(last);
      expect((await readSet()).members).toEqual([]);
    },
  );

  it("matters at each limit by itself", async () => {
    const [one, other] = openServers();
    const [first, second] = [work, openWork(1, { key: "second" })];
    await one.inspect(waits(5000, second));
    const asked = [waits(0, first), waits(0, second)];
    const { admitted, limits } = await other.check(asked);
    expect({ admitted, rooms: limits.map(({ room }) => room) }).toEqual({
      admitted: false,
      rooms: [true, false],
    });
    // Nobody can wait at the second one there, and so nobody is kept back either.
    expect((await other.check([waits(0, first), second])).admitted).toBe(true);
  });

  it("stays the same when somebody looks after the clock went back a little", async () => {
    const limit = openWork(2, { key: "work" });
    const both = { ...limit, units: 2 };
    const [died, alive, one] = openServers();
    const other = openServer();
    await died.check(waits(0, limit), SECOND_MS);
    pass(700);
    const running = await alive.check(waits(0, limit), HOUR_MS);
    await one.inspect(waits(8 * SECOND_MS, limit));
    pass(250);
    await alive.renew([{ work: running }]);
    pass(-100);
    await other.inspect(limit);
    await alive.finish(running);
    // Now the place of the one that died is over too.
    pass(160);
    expect((await other.check(waits(3 * SECOND_MS, both))).admitted).toBe(false);
    expect((await one.check(waits(8 * SECOND_MS, both))).admitted).toBe(true);
  });

  it("stays the same when that look finds that all work is over", async () => {
    const limit = openWork(2, { key: "work" });
    const both = { ...limit, units: 2 };
    const [died, alive, one] = openServers();
    const other = openServer();
    await died.check(waits(0, limit), SECOND_MS);
    pass(700);
    const running = await alive.check(waits(0, limit), HOUR_MS);
    await one.inspect(waits(8 * SECOND_MS, limit));
    pass(310);
    // The last write comes after the end of the place of the one that died.
    await alive.renew([{ work: running }]);
    await alive.finish(running);
    pass(-100);
    await other.inspect(limit);
    expect((await other.check(waits(3 * SECOND_MS, both))).admitted).toBe(false);
    expect((await one.check(waits(8 * SECOND_MS, both))).admitted).toBe(true);
  });

  it("is forgotten soon after its last look, also while others get in", async () => {
    const [one, other, third] = openServers();
    const limit = openWork(3, { key: "work" });
    await one.inspect(waits(5000, limit));
    pass(TURN_MS / 2);
    expect((await other.check(waits(0, limit))).admitted).toBe(true);
    expect((await third.check(waits(1000, limit))).admitted).toBe(true);
    expect((await other.check(waits(0, limit))).admitted).toBe(false);
    pass(TURN_MS / 2 + 1);
    expect((await other.check(waits(0, limit))).admitted).toBe(true);
  });

  it("keeps room for a large one no longer than until its turn is over, or its server names somebody else", async () => {
    const [busy, one, other] = openServers();
    const limit = openWork(4, { key: "work" });
    await busy.check(waits(0, limit));
    const large = { ...limit, units: 4 };
    // It has died, or can't reach Redis.
    await one.inspect(waits(5000, large));
    pass(TURN_MS - 1);
    expect((await other.check(waits(0, limit))).admitted).toBe(false);
    pass(1);
    expect((await other.check(waits(0, limit))).admitted).toBe(true);
    // The large one gives up, and somebody behind it is the first one there.
    await one.inspect(waits(5000, large));
    expect((await other.check(waits(0, limit))).admitted).toBe(false);
    await one.inspect(waits(4000, limit));
    expect((await other.check(waits(0, limit))).admitted).toBe(true);
  });

  it("leaves nothing in Redis once nobody waits, however many get in", async () => {
    const [one, other] = openServers();
    await one.inspect(waits(5000));
    let running = await one.check(waits(5000));
    for (let i = 0; i < 4; i++) {
      pass(TURN_MS / 3);
      await one.finish(running);
      running = await other.check(isNew);
      expect(running.admitted).toBe(true);
      await other.finish(running);
      running = await one.check(waits(500));
    }
    expect((await readSet()).turns).toEqual([]);
  });

  it("changes nothing about places that end by themselves or live on", async () => {
    const [busy, one, other] = openServers();
    const limit = openWork(2, { key: "work" });
    const [short, long] = [
      await busy.check(waits(0, limit), SECOND_MS),
      await busy.check(waits(0, limit), SECOND_MS),
    ];
    pass(SECOND_MS - 1);
    await one.inspect(waits(5000, limit));
    expect(await busy.renew([{ work: long }], 60 * SECOND_MS)).toEqual([]);
    pass(1);
    // The first place is over now, and it is kept for the one that waits.
    expect((await other.check(waits(0, limit))).admitted).toBe(false);
    expect((await one.check(waits(5001, limit))).admitted).toBe(true);
    expect((await other.check(waits(0, limit))).admitted).toBe(false);
    await other.inspect(waits(3000, limit));
    await busy.finish(short);
    await busy.finish(long);
    expect(await other.check(waits(3000, limit))).toMatchObject({
      admitted: true,
      first: { left: 0 },
    });
  });

  it.each([
    { what: "alone", beside: [] },
    { what: "beside a rate", beside: [exactRate(9, HOUR_MS)] },
    { what: "beside open work where nobody can wait", beside: [openWork(9, { key: "other" })] },
  ])("is forgotten by Redis soon after the last work: $what", async ({ beside }) => {
    const [busy, one] = openServers();
    const running = await busy.check([isNew, ...beside], 9 * HOUR_MS);
    await one.inspect(waits(5000));
    expect((await readSet()).lives).toBeGreaterThan(8 * HOUR_MS);
    await busy.finish(running);
    for (const isBefore of [true, false]) {
      const { members, lives } = await readSet();
      expect(members).toEqual([expect.stringContaining("next:")]);
      expect(lives).toBeLessThanOrEqual(2 * SECOND_MS * LONGER);
      expect(lives).toBeGreaterThan(SECOND_MS * LONGER);
      if (isBefore) await one.inspect(waits(5000));
    }
  });

  it("looks again after a quarter of the time that the last work of others took", async () => {
    const [busy, one] = openServers();
    await busy.check(isNew);
    // Nobody has got in since somebody waits, so the limiter looks at its own pace.
    expect(await one.inspect(waits(1000))).not.toHaveProperty("lookAgainMs");
    const lookAfter = async (ms: number, who = busy) => {
      const limit = openWork(9, { key: newApp() });
      await one.inspect(waits(1000, limit));
      await who.check(waits(0, limit));
      pass(ms);
      return (await one.inspect(waits(1000 + ms, limit))).lookAgainMs;
    };
    expect(await lookAfter(40)).toBe(50);
    expect(await lookAfter(400)).toBe(100);
    expect(await lookAfter(590)).toBe(147);
    // Its own work wakes a server, so it has no reason to look often.
    expect(await lookAfter(40, one)).toBe(250);
  });

  it("has the others look again as soon as its turn is over, and twice a second at the least", async () => {
    const [one, other] = openServers();
    await one.inspect(waits(5000));
    expect((await other.inspect(waits(3000))).lookAgainMs).toBe(500);
    pass(400);
    expect((await other.inspect(waits(3400))).lookAgainMs).toBe(TURN_MS - 400);
    pass(TURN_MS - 400);
    await other.inspect(waits(4000));
    expect((await other.check(waits(4000))).admitted).toBe(true);
  });

  it.each([
    { what: "a quota", limits: [openWork(5), longQuota(9)] },
    { what: "a rate", limits: [openWork(5), exactRate(9, HOUR_MS)] },
    { what: "a cost of 2", limits: [openWork(5, { units: 2 })] },
  ])(
    "answers a check again whose deadline is over, or nobody would give back what it took: $what",
    async ({ limits }) => {
      const [{ store }, other] = openServers();
      const [first, ...rest] = limits.map((limit) => ({ ...limit, key: `test:${limit.key}` }));
      const check = {
        process: "0123456789ab",
        number: 1,
        limits: [waits(0, first), ...rest],
        placeLastsMs: HOUR_MS,
      };
      const checked = await store.check(check, { signal: new AbortController().signal });
      await other.inspect(waits(5000, limits[0]));
      const deadline = new AbortController();
      const again = store.check(check, { signal: deadline.signal });
      deadline.abort();
      const { admitted, limits: answers } = await again;
      expect(admitted).toBe(true);
      expect(answers.map(({ left }) => left)).toEqual(checked.limits.map(({ left }) => left));
    },
  );

  it("answers a check that arrives again as the first time, also when another one is next by then", async () => {
    const [one, other] = openServers();
    const limit = openWork(2, { key: "work" });
    for (const asked of [waits(0, limit), waits(100, limit), waits(0, { ...limit, units: 2 })]) {
      const checked = await other.check(asked);
      await one.inspect(waits(5000, limit));
      const { admitted, first } = await other.repeatCheck(checked);
      expect({ admitted, left: first.left }).toEqual({ admitted: true, left: checked.first.left });
      await other.finish(checked);
      // The next one of that server stays next, whatever arrives again.
      const isIn = await one.check(waits(5000, { ...limit, units: 2 }));
      await one.inspect(waits(4000, limit));
      expect((await one.repeatCheck(isIn)).admitted).toBe(true);
      expect((await readSet()).turns).toEqual([expect.not.stringContaining("next:-:")]);
      await one.finish(isIn);
      pass(TURN_MS + 1);
    }
  });

  it("isn't changed by a question of the app, which hears what a request would", async () => {
    const [one, other] = openServers();
    expect(await other.inspect(isNew)).not.toHaveProperty("lookAgainMs");
    expect((await readSet()).turns).toEqual([]);
    await one.inspect(waits(5000));
    expect(await other.inspect(isNew)).toMatchObject({ room: false, left: 0 });
    expect((await one.check(waits(5000))).admitted).toBe(true);
  });

  it("isn't changed by somebody who only asks what is free, and who hears of a place that is kept", async () => {
    const [one, other] = openServers();
    await other.inspect(waits(3000));
    expect(await one.inspect(work)).toMatchObject({ room: true, left: 1 });
    expect((await one.check(isNew)).admitted).toBe(false);
    expect((await other.check(waits(3000))).admitted).toBe(true);
  });

  it("changes nothing for a server that knows no order, and which counts as before", async () => {
    const [one, other, old] = openServers();
    await one.inspect(waits(5000));
    const running = await old.check(work);
    expect(running.admitted).toBe(true);
    expect((await one.check(waits(5000))).admitted).toBe(false);
    // It takes the whole set away with its last place, so only the next look says again who is next.
    await old.finish(running);
    await one.inspect(waits(5000));
    expect((await other.check(isNew)).admitted).toBe(false);
    expect((await one.check(waits(5000))).admitted).toBe(true);
    expect((await old.check(work)).admitted).toBe(false);
  });

  it.each([2 * SECOND_MS, HOUR_MS])(
    "keeps nobody back when the clock went back meanwhile, and the next look decides anew: by %i ms",
    async (ms) => {
      const [busy, one, other] = openServers();
      const limit = openWork(2, { key: "work" });
      const running = await busy.check(waits(0, limit));
      await one.inspect(waits(5000, limit));
      pass(-ms);
      expect(await busy.renew([{ work: running }])).toEqual([]);
      const last = await other.check(waits(0, limit));
      expect(last).toMatchObject({ admitted: true, first: { left: 0 } });
      await other.inspect(waits(2000, limit));
      await other.finish(last);
      expect((await one.check(waits(0, limit))).admitted).toBe(false);
      expect((await other.check(waits(2000, limit))).admitted).toBe(true);
    },
  );

  it("is no open work: it isn't counted, a reset finds nothing, and a lost place comes back beside it", async () => {
    const [busy, one] = openServers();
    const limit = openWork(3, { key: "work" });
    const running = await busy.check(waits(0, limit));
    await client.del(placesKey());
    await one.inspect(waits(5000, limit));
    expect(await one.left(limit)).toBe(3);
    expect(await one.reset(limit)).toBe(false);
    expect(await busy.renew([{ work: running, putBack: true }])).toEqual([0]);
    expect(await one.left(limit)).toBe(2);
    expect((await readSet()).turns).toHaveLength(1);
    await busy.finish(running);
    expect(await one.left(limit)).toBe(3);
  });

  describe("what is sent", () => {
    const checks = () =>
      sent.filter(([, script = ""]) => isShortCheck(script) || isLargeCheck(script));

    it.each([
      { what: "one", limits: [work], isSame: true },
      { what: "beside a rate", limits: [work, exactRate(5, HOUR_MS)], isSame: true },
      // The large script has to look whether somebody waits, and the short one sees it in any case.
      { what: "of 2 units", limits: [openWork(5, { key: "work", units: 2 })], isSame: false },
    ])("is the same for somebody new, whether requests may wait or not: $what", async (row) => {
      const { limits, isSame } = row;
      const mayWait = limits.map((limit) => (limit.key === "work" ? waits(0, limit) : limit));
      for (const asked of [limits, mayWait]) await openServer().check(asked);
      expect(checks()).toHaveLength(2);
      // The place of the work and where the check is remembered name the server.
      const [one, other] = checks().map(([, script, ...values]) => {
        return { script, values: values.map((value) => value.replace(/[\da-f]{12}/, "server")) };
      });
      expect(one?.script).not.toMatch(/next:|waitedMs|places\.turn/);
      expect(one?.script === other?.script).toBe(isSame);
      expect(one?.values).toEqual(other?.values);
    });

    it.each([
      { what: "alone", limits: [work] },
      { what: "beside a rate", limits: [work, exactRate(5, HOUR_MS)] },
    ])("takes the whole set away with the last place where nobody can wait: $what", async (row) => {
      const [one] = openServers();
      await one.finish(await one.check(row.limits));
      const end = sent.map(([, script = ""]) => script).findLast((text) => text.includes("ZREM"));
      expect(end).toContain("else redis.call('DEL', ");
    });

    it.each([
      { what: "a cost of 1", limit: isNew, afterPlaceIsOver: 2 },
      {
        what: "a cost of 2",
        limit: waits(0, openWork(5, { key: "work", units: 2 })),
        afterPlaceIsOver: 1,
      },
    ])("is one check while nobody waits, and one more while somebody does: $what", async (row) => {
      const { limit, afterPlaceIsOver } = row;
      const [one, other] = openServers();
      await one.check(limit, SECOND_MS);
      expect(checks()).toHaveLength(1);
      // As without anybody who waits: the short script leaves such a place to the large one.
      pass(SECOND_MS + 1);
      sent.length = 0;
      await one.check(limit);
      expect(checks()).toHaveLength(afterPlaceIsOver);
      await other.inspect(waits(5000));
      sent.length = 0;
      await one.check(limit);
      expect(checks()).toHaveLength(2);
    });

    it("makes Redis write once for each question of whoever stays next", async () => {
      const [busy, one] = openServers();
      await busy.check(isNew);
      await one.inspect(waits(5000));
      await client.config("RESETSTAT");
      // How long a question takes on its way differs a little.
      for (const waitedMs of [5103, 5196, 5300]) {
        pass(100);
        await one.inspect(waits(waitedMs));
      }
      expect((await one.check(waits(5300))).admitted).toBe(false);
      const said = await client.info("commandstats");
      const written = [
        ...said.matchAll(/cmdstat_(zadd|zrem|zremrangebyscore|pexpire):calls=(\d+)/g),
      ];
      expect(written.map(([, name, calls]) => `${name} ${calls}`)).toEqual(["zadd 4"]);
    });

    it("is one check for somebody who has waited", async () => {
      const [one, other] = openServers();
      await one.inspect(waits(5000));
      await other.inspect(waits(1000));
      sent.length = 0;
      await other.check(waits(1000));
      await one.check(waits(5000));
      expect(checks()).toHaveLength(2);
    });
  });

  it.each([1, 2, 3, 4, 5, 6])(
    "never lets in more than may, and refuses only for somebody who waits longer: run %i",
    async (seed) => {
      const random = randomFrom(seed);
      const limits = [
        openWork(random.int(1, 3), { key: "one" }),
        openWork(random.int(1, 3), { key: "two" }),
      ];
      interface Line {
        readonly server: StoreProcess;
        /** One that knows no order. */
        readonly isOld: boolean;
        readonly asked: readonly StoreLimit[];
        since: number;
        lookedAt: number;
      }
      const arrive = (isOld: boolean, server = openServer()): Line => ({
        server,
        isOld,
        asked: random.pick(limits.slice(0, 1), limits.slice(1), limits).map((limit) => ({
          ...limit,
          units: random.int(1, limit.size),
        })),
        since: clock.now,
        lookedAt: 0,
      });
      const lines = Array.from({ length: 5 }, (_, i) => arrive(i === 4));
      const goneFrom: Line[] = [];
      const running: { readonly line: Line; readonly checked: Checked }[] = [];
      const free = ({ key, size }: StoreLimit) =>
        size -
        running
          .flatMap(({ line }) => line.asked)
          .filter((one) => one.key === key)
          .reduce((sum, { units }) => sum + units, 0);
      const asNow = ({ asked, since, isOld }: Line) =>
        asked.map((limit) => (isOld ? limit : waits(clock.now - since, limit)));
      const [tooMany, keptBack, keptBackByNobody]: [Line[], Line[], Line[]] = [[], [], []];
      for (let step = 0; step < 400; step++) {
        const at = random.int(0, lines.length - 1);
        const line = lines[at] as Line;
        if (random.chance(0.3)) pass(random.int(1, 400));
        if (random.chance(0.4)) {
          const [done] = running.splice(random.int(0, running.length), 1);
          if (done !== undefined) await done.line.server.finish(done.checked);
        } else if (random.chance(0.5)) {
          const full = asNow(line).find((limit) => limit.units > free(limit)) ?? asNow(line)[0];
          await line.server.inspect(full as StoreLimit);
          line.lookedAt = clock.now;
        } else {
          if (random.chance(0.3)) {
            // Whoever waited there gives up, and somebody new comes.
            goneFrom.push({ ...line });
            line.since = clock.now;
          }
          const hasRoom = line.asked.every((limit) => limit.units <= free(limit));
          const checked = await line.server.check(asNow(line));
          if (checked.admitted) {
            if (!hasRoom) tooMany.push(line);
            running.push({ line, checked });
            lines[at] = arrive(line.isOld, line.server);
          } else if (hasRoom) {
            keptBack.push(line);
            const isBehind = [...lines, ...goneFrom].some(
              (other) =>
                !other.isOld &&
                other.server !== line.server &&
                other.since + 1000 <= line.since &&
                other.lookedAt + TURN_MS >= clock.now,
            );
            if (!isBehind) keptBackByNobody.push(line);
          }
        }
      }
      expect({ tooMany, keptBackByNobody }).toEqual({ tooMany: [], keptBackByNobody: [] });
      expect(keptBack.length).toBeGreaterThan(0);
    },
  );
});

describe.each(programs)("servers of an app on $name", (program) => {
  let server: RedisServer;
  const clients: Redis[] = [];
  beforeAll(async () => {
    server = await startServer(program);
  });
  afterAll(async () => {
    for (const client of clients) client.disconnect();
    await server.close();
  });

  it.each([
    { size: 1, units: 1 },
    { size: 3, units: 1 },
    { size: 3, units: 3 },
  ])(
    "let everybody in who waits while another one works through a list: $units of $size units each",
    async ({ size, units: needed }) => {
      const app = newApp();
      const openLimits = () => {
        const client = new Redis(server.socket);
        clients.push(client);
        const overLimit = { waitUpTo: { minutes: 1 } };
        return defineLimits(
          { exports: concurrency(size, { counts: "units", overLimit }) },
          { store: redis(client, { app }), log: () => undefined },
        );
      };
      const work = async (limits: ReturnType<typeof openLimits>, units: number) => {
        const held = await limits.hold({ exports: "ada" }, { cost: { units } });
        if (!held.ok) throw new Error("It had a minute");
        await new Promise((resolve) => setTimeout(resolve, 10));
        await held.end();
      };
      const [list, ...others] = [openLimits(), openLimits(), openLimits(), openLimits()] as const;
      // Far more than it takes. With one at once, chance alone hardly ever lets all of the others in so soon.
      const most = 600 * size;
      let [areIn, done] = [false, 0];
      const workThrough = async () => {
        for (; !areIn && done < most; done++) await work(list, 1);
      };
      // One more than may work at once, so that the next one of the list always waits already.
      const working = Array.from({ length: size + 1 }, workThrough);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await Promise.all(others.map((limits) => work(limits, needed)));
      const wereInTime = done < most;
      areIn = true;
      await Promise.all(working);
      expect(wereInTime).toBe(true);
      await Promise.all(
        [list, ...others].map((limits) => limits.close({ within: { seconds: 0 } })),
      );
    },
    60_000,
  );
});
