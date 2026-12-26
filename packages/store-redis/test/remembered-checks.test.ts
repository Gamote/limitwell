import { setImmediate } from "node:timers/promises";
import { Redis } from "ioredis";
import { Valkey } from "iovalkey";
import type { StoreLimit } from "limitwell/store";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exactRate,
  failuresAtPace,
  longQuota,
  openWork,
  rateAtPace,
} from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { HOUR_MS, TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { redis } from "../src/index.ts";
import { type ClientKind, clientKinds, unusualClientKinds } from "./clients.ts";
import { openNetwork } from "./network.ts";
import { newApp, showConnection } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";
import { isLargeCheck, type Send } from "./short-script.ts";

/** So many calls of a process that come one after the other share a key. */
const TOGETHER = 128;
/** After so many more, the key of any call before them has been full for long. */
const MANY = 2 * TOGETHER;

const ROOMY = exactRate(100_000, HOUR_MS, { key: "roomy", groupMs: 30_000 });
const PACE = rateAtPace(1000, HOUR_MS, { key: "pace" });
/** The short script leaves it to the large one, as long as something is used at the other pace. */
const FASTER = { ...PACE, microsecondsPerUnit: PACE.microsecondsPerUnit / 2 };

const isFunction = ({ name }: ClientKind) => name === "a function";

describe.each(programs)("the checks that $name remembers", (program) => {
  let server: RedisServer;
  let look: Redis;
  beforeAll(async () => {
    server = await startServer(program);
    look = new Redis(server.socket);
  });
  afterAll(async () => {
    look.disconnect();
    await server.close();
  });

  /** The keys that remember calls, by what they hold and their position. */
  const readKeys = async (app: string) => {
    const keys = await look.keys(`*{${app}}:1:*`);
    return keys
      .flatMap((key) => /:1:(checks|calls):[^:]+:(\d+)$/.exec(key)?.slice(1).join(" ") ?? [])
      .toSorted();
  };

  /** Connected already, so that each check leaves over the same connection. */
  const open = async (kind: ClientKind | undefined = clientKinds[0], socket = server.socket) => {
    const { client, isConnected = () => true, close } = (kind as ClientKind).open(socket);
    while (!isConnected()) await setImmediate();
    const app = newApp();
    const process = new StoreProcess(redis(client, { app }), "test", new TestClock());
    return { app, process, close };
  };

  const checkOften = async (process: StoreProcess, limits: readonly StoreLimit[], times = MANY) => {
    for (let i = 0; i < times; i++) await process.check(limits);
  };

  it.each([...clientKinds, ...unusualClientKinds].filter((kind) => !isFunction(kind)))(
    "go as soon as all that share a key are answered: $name",
    async (kind) => {
      const { app, process, close } = await open(kind);
      await checkOften(process, [ROOMY]);
      expect(await readKeys(app)).toEqual(["checks 2"]);
      close();
    },
  );

  it.each(clientKinds.filter(isFunction))(
    "stay when the client can't tell over which connection an answer came: $name",
    async (kind) => {
      const { app, process, close } = await open(kind);
      await checkOften(process, [ROOMY]);
      expect(await readKeys(app)).toEqual(["checks 0", "checks 1", "checks 2"]);
      close();
    },
  );

  it.each([
    { what: "a rate at a pace", limits: [PACE] },
    { what: "a rate and open work", limits: [PACE, openWork(1000)] },
    { what: "a cost above 1", limits: [{ ...ROOMY, units: 2 }] },
    { what: "failures", limits: [failuresAtPace(1000, HOUR_MS)] },
    { what: "a quota", limits: [longQuota(1000)] },
    { what: "one that both scripts are asked for", limits: [PACE], others: [FASTER] },
  ])("go after every kind of check: $what", async ({ limits, others = limits }) => {
    const { app, process, close } = await open();
    for (let i = 0; i < MANY; i++) await process.check(i % 2 === 0 ? limits : others);
    expect(await readKeys(app)).toEqual(["checks 2"]);
    close();
  });

  it.each([1, 2])("go with a request that is refused: a cost of %i", async (units) => {
    const { app, process, close } = await open();
    const full = exactRate(units, HOUR_MS, { units });
    await checkOften(process, [ROOMY], TOGETHER - 2);
    await process.check(full);
    expect(await readKeys(app)).toEqual(["checks 0"]);
    expect((await process.check(full)).admitted).toBe(false);
    expect(await readKeys(app)).toEqual([]);
    close();
  });

  it.each([1, 2])(
    "stay when one of them had no answer but an error: a cost of %i",
    async (units) => {
      const { app, process, close } = await open();
      await look.lpush(`{${app}}:1:test:broken`, "no count");
      await expect(process.check(exactRate(5, HOUR_MS, { key: "broken", units }))).rejects.toThrow(
        "WRONGTYPE",
      );
      await checkOften(process, [ROOMY]);
      expect(await readKeys(app)).toEqual(["checks 0", "checks 2"]);
      close();
    },
  );

  const rows = [
    { what: "the short script", asked: ROOMY, before: ROOMY, skip: 0 },
    {
      what: "the large script",
      asked: { ...ROOMY, units: 2 },
      before: { ...ROOMY, units: 2 },
      skip: 0,
    },
    { what: "the large script after the short one", asked: FASTER, before: PACE, skip: 1 },
  ];
  it.each([
    ...rows.map((row) => ({ ...row, name: "ioredis", connect: (to: string) => new Redis(to) })),
    ...rows.map((row) => ({ ...row, name: "iovalkey", connect: (to: string) => new Valkey(to) })),
  ])(
    "count once when the first copy arrives long after the answer: $name, $what",
    async ({ asked, before, skip, connect }) => {
      const network = await openNetwork(server.socket);
      const client = connect(network.socket);
      client.on("error", () => {});
      await client.ping();
      const process = new StoreProcess(redis(client, { app: newApp() }), "test", new TestClock());
      for (const limit of [before, asked, before]) await process.check(limit);
      await process.left(asked);
      // By then the store knows the names of its scripts, so no other command of it is on its way.
      await client.ping();
      const arrive = network.holdCommand(skip);
      expect((await process.check(asked)).admitted).toBe(true);
      await checkOften(process, [exactRate(1000, HOUR_MS, { key: "others" })]);
      const left = await process.left({ ...asked, units: 1 });
      await arrive();
      expect(await process.left({ ...asked, units: 1 })).toBeCloseTo(left, 0);
      client.disconnect();
      await network.close();
    },
  );

  it.each([
    {
      what: "a correction",
      call: async (process: StoreProcess) => process.finish(await process.check(PACE), 5),
    },
    { what: "a pause", call: (process: StoreProcess) => process.pause(PACE, 1000) },
    { what: "a reset", call: (process: StoreProcess) => process.reset(PACE) },
  ])("have keys of their own, and $what stays remembered", async ({ call }) => {
    const { app, process, close } = await open();
    await call(process);
    await checkOften(process, [ROOMY]);
    expect(await readKeys(app)).toEqual(["calls 0", "checks 2"]);
    close();
  });

  it("go also when the last answer comes after others have begun a key of their own", async () => {
    const { app, process, close } = await open();
    process.countCallsFrom(TOGETHER - 2);
    await Promise.all([process.check(ROOMY), process.check(ROOMY)]);
    expect(await readKeys(app)).toEqual(["checks 0", "checks 1"]);
    await process.check(ROOMY);
    expect(await readKeys(app)).toEqual(["checks 1"]);
    close();
  });

  it("go with a check that is asked once more, since somebody waits on another server", async () => {
    const [one, other] = [await open(), new Redis(server.socket)];
    const [limit, waits] = [
      { ...openWork(5, { units: 2 }), waitedMs: 0 },
      { ...openWork(5), waitedMs: 5000 },
    ];
    await checkOften(one.process, [ROOMY], TOGETHER - 1);
    await new StoreProcess(redis(other, { app: one.app }), "test", new TestClock()).inspect(waits);
    expect((await one.process.check(limit)).admitted).toBe(true);
    expect(await readKeys(one.app)).toEqual(["checks 1"]);
    other.disconnect();
    one.close();
  });

  it("stay until the large script has answered what the short one left to it", async () => {
    const client = new Redis(server.socket);
    await client.ping();
    let answer = () => {};
    const isAnswered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let hasDecided = () => {};
    const isDecided = new Promise<void>((resolve) => {
      hasDecided = resolve;
    });
    const send: Send = async ([name = "", ...rest]) => {
      const said = await client.call(name, ...rest);
      if (!isLargeCheck(rest[0] ?? "")) return said;
      hasDecided();
      await isAnswered;
      return said;
    };
    const app = newApp();
    const process = new StoreProcess(
      redis(showConnection(send, client), { app }),
      "test",
      new TestClock(),
    );
    await process.check(PACE);
    process.countCallsFrom(TOGETHER - 2);
    const both = [process.check(FASTER), process.check(ROOMY)];
    await isDecided;
    await process.check(ROOMY);
    expect(await readKeys(app)).toEqual(["checks 0", "checks 1"]);
    answer();
    await Promise.all(both);
    await process.check(ROOMY);
    expect(await readKeys(app)).toEqual(["checks 1"]);
    client.disconnect();
  });

  it("stay known when one begins after others with a higher number", async () => {
    const { process, close } = await open();
    process.countCallsFrom(TOGETHER - 2);
    // Both leave at once, so the next check deletes the key of the first.
    await Promise.all([process.check(ROOMY), process.check(ROOMY)]);
    process.countCallsFrom(1);
    const late = await process.check(ROOMY);
    process.countCallsFrom(TOGETHER + 1);
    await checkOften(process, [ROOMY]);
    const left = await process.left(ROOMY);
    expect((await process.repeatCheck(late)).admitted).toBe(true);
    expect(await process.left(ROOMY)).toBe(left);
    close();
  });

  /** What an app may do that puts something of its own around a store. */
  it.each([
    { what: "after its answer was lost, and many others", isLost: true, others: MANY, counted: 1 },
    { what: "after its answer came late", isLost: false, others: 1, counted: 1 },
    // By then its key has gone. It counts once more, so nobody gets in for nothing.
    {
      what: "after its answer came late, and many others",
      isLost: false,
      others: MANY,
      counted: 2,
    },
  ])("count when the app asks again $what: $counted", async ({ isLost, others, counted }) => {
    const client = new Redis(server.socket);
    await client.ping();
    let isFirst = true;
    let answer = () => {};
    const isLate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const send: Send = async ([name = "", ...rest]) => {
      const isHeld = isFirst;
      isFirst = false;
      const said = await client.call(name, ...rest);
      if (isHeld) await isLate;
      if (isHeld && isLost) throw new Error("the answer was lost");
      return said;
    };
    const process = new StoreProcess(
      redis(showConnection(send, client), { app: newApp() }),
      "test",
      new TestClock(),
    );
    const first = process.check(ROOMY).catch(() => undefined);
    await checkOften(process, [PACE], others - 1);
    answer();
    await first;
    await process.check(PACE);
    process.countCallsFrom(0);
    await process.check(ROOMY);
    expect(await process.left(ROOMY)).toBe(100_000 - counted);
    client.disconnect();
  });

  it("are deleted once, and not again with every check", async () => {
    const { process, close } = await open();
    const countDeletes = async () =>
      Number(/cmdstat_del:calls=(\d+)/.exec(await look.info("commandstats"))?.[1] ?? 0);
    const before = await countDeletes();
    await checkOften(process, [ROOMY], 4 * TOGETHER);
    expect((await countDeletes()) - before).toBe(4);
    close();
  });

  it("go for each limiter by itself, also when several share a store", async () => {
    const { app, process, close } = await open();
    const other = new StoreProcess(process.store, "test", new TestClock());
    for (let i = 0; i < MANY; i++) await Promise.all([process.check(ROOMY), other.check(ROOMY)]);
    expect(await readKeys(app)).toEqual(["checks 2", "checks 2"]);
    expect(await process.left(ROOMY)).toBe(100_000 - 2 * MANY);
    close();
  });
});
