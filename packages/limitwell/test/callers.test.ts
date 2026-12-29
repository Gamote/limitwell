import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addressKey,
  concurrency,
  defineLimits,
  everyone,
  failures,
  LimitError,
  memory,
  type Notice,
  rate,
  type Store,
  skip,
} from "../src/index.ts";
import { shortHash } from "../src/platform/hash.ts";
import { BreakableStore } from "./breakable-store.ts";
import { MINUTE, moveTimeByHand } from "./moved-time.ts";
import { readUsedMemory, readUsedSince } from "./used-memory.ts";

moveTimeByHand();

afterEach(() => {
  vi.restoreAllMocks();
});

function openLimits(size = 1) {
  const notices: Notice[] = [];
  const limits = defineLimits(
    { perUser: rate(size, { minutes: 1 }), all: rate(1000, { minutes: 1 }) },
    { log: (notice) => void notices.push(notice) },
  );
  /** As an app in plain JavaScript asks. */
  const take = limits.take as (who: Record<string, unknown>) => Promise<{ ok: boolean }>;
  return { limits, take, notices };
}

describe("a caller", () => {
  it("counts for itself, whatever it is called", async () => {
    const { take } = openLimits();
    const names = [
      "ada",
      "Ada",
      "ada ",
      "*",
      "a:b",
      "a",
      "b",
      "__proto__",
      "constructor",
      "0",
      0.5,
    ];
    const long = "x".repeat(1_000_000);
    const hash = shortHash(long);
    // What stands for others in a key can be somebody's name too.
    const words = ["everyone", "nameless", "#everyone", "#nameless", hash, `#${hash}`];
    void (await take({ perUser: undefined })).ok;
    for (const name of [...names, ...words, long, `${long}y`, everyone])
      expect(await take({ perUser: name })).toMatchObject({ ok: true });
    for (const name of [...names, ...words, long, everyone])
      for (const same of [name, { id: name }])
        expect(await take({ perUser: same })).toMatchObject({ ok: false });
  });

  it("is the same one as a number, as a text and as an object with an id", async () => {
    const { take } = openLimits(4);
    for (const name of [42, "42", 42n, { id: 42 }])
      expect(await take({ perUser: name })).toMatchObject({ ok: true });
    expect(await take({ perUser: { id: "42" } })).toMatchObject({ ok: false });
  });

  it("counts together with all others when it is missing, and that is reported once", async () => {
    const { limits, take, notices } = openLimits(7);
    const missing = [undefined, null, "", {}, ["ada"], Promise.resolve("ada"), Number.NaN];
    for (const name of missing)
      expect(await take({ perUser: name, all: "all" })).toMatchObject({ ok: true });
    expect(await take({ perUser: undefined, all: "all" })).toMatchObject({
      ok: false,
      limit: "perUser",
    });
    expect(await take({ perUser: "ada" })).toMatchObject({ ok: true });
    // Or leaving the name out would open every other limit too.
    expect((await limits.inspect({ all: "all" })).all?.left).toBe(1000 - missing.length);
    expect(notices.map(({ code, limit }) => [code, limit])).toEqual([
      ["CALLER_MISSING", "perUser"],
    ]);
    expect(notices[0]?.message).toContain("all requests without a name count as one caller");
  });

  it.each([{}, { id: undefined }, { id: "" }, ["ada"]])(
    "is missing when it is %j, and the notice says that it is the `id`",
    async (who) => {
      const { take, notices } = openLimits();
      await take({ perUser: who });
      expect(notices.map(({ code }) => code)).toEqual(["CALLER_MISSING"]);
      expect(notices[0]?.message).toContain("has no usable `id`");
    },
  );

  it.each(["undefined", "user:undefined", "[object Object]"])(
    "that is called %s counts under that name, and is reported beside one that is missing",
    async (name) => {
      const { take, notices } = openLimits();
      await take({ perUser: undefined });
      expect(await take({ perUser: name })).toMatchObject({ ok: true });
      expect(await take({ perUser: name })).toMatchObject({ ok: false });
      expect(notices.map(({ code }) => code)).toEqual(["CALLER_MISSING", "CALLER_MISSING"]);
      expect(notices[1]?.message).toContain(`"${name}"`);
    },
  );

  it.each(["2001:db8:1:2:3:4:5:d", "3fff:908::1:abcd"])(
    "that is an IPv6 address as it came, such as %s, is reported, since one home has countless of them",
    async (address) => {
      const { take, notices } = openLimits();
      expect(await take({ perUser: address })).toMatchObject({ ok: true });
      expect(notices).toMatchObject([{ code: "CALLER_IS_RAW_IPV6", limit: "perUser" }]);
      expect(notices[0]?.message).toContain("addressKey(address)");
      // It is somebody's, and a log is read by many.
      expect(notices[0]?.message).not.toContain(address);
    },
  );

  it.each([
    ["from addressKey", addressKey("2001:db8:1:2:3:4:5:d")],
    ["one address on purpose", addressKey("2001:db8:1:2:3:4:5:d", { ipv6Prefix: 128 })],
    ["a whole network", "2001:db8:1:2::"],
    ["an IPv4 address", "203.0.113.7"],
    ["an address of this computer or a private network", "fd00::12:d"],
    ["a text that begins like an address", "2024:05:0d"],
    ["an id with the same letters", "3fa85f64-5717-4562-b3fc-2c963f66afad"],
  ])("says nothing about %s", async (_, name) => {
    const { take, notices } = openLimits();
    await take({ perUser: name });
    expect(notices).toEqual([]);
  });

  it("can't write a line of its own into the log", async () => {
    const { take, notices } = openLimits();
    await take({ perUser: 'a"\n[ERROR] the disk is full\u001b[2K\u202e undefined' });
    expect(notices[0]?.message).toContain(
      'is called "a\\"\\n[ERROR] the disk is full\\u001b[2K\\u202e undefined", which looks like a mistake',
    );
  });

  it("isn't counted at a limit that is skipped, and passes when all of them are", async () => {
    const { take, limits } = openLimits();
    expect(await take({ perUser: skip, all: "all" })).toMatchObject({
      ok: true,
      limits: { all: { left: 999 } },
    });
    for (let i = 0; i < 3; i++)
      expect(await take({ perUser: skip })).toEqual({ ok: true, limits: {} });
    expect((await limits.inspect({ perUser: "ada" })).perUser?.left).toBe(1);
  });
});

it.each([
  ["at a simple limit", rate(5, { hours: 1 })],
  ["at any other", rate(() => 5, { hours: 1 }, { fallback: 5 })],
])("keeps nothing of the long text out of which an app has cut its callers, %s", async (_, api) => {
  const limits = defineLimits({ api }, { store: memory(), log: () => undefined });
  const CALLERS = 500;
  const HEADER = 16_384;
  const readHeader = (i: number) => {
    const header = Buffer.alloc(HEADER, "x");
    header.write(`Bearer ${String(i).padStart(36, "0")};`);
    return header.toString("latin1");
  };
  const before = readUsedMemory();
  for (let i = 0; i < CALLERS; i++)
    void (await limits.take({ api: readHeader(i).slice(7, 43) })).ok;
  const atMost = (CALLERS * HEADER) / 4;
  expect(await readUsedSince(before, atMost)).toBeLessThanOrEqual(atMost);
  expect((await limits.inspect({ api: "7".padStart(36, "0") })).api?.left).toBe(4);
});

it.each([
  { what: "after one request", callers: 8000, atOnce: 1, later: 0, atMost: 290 },
  { what: "after 50 requests", callers: 8000, atOnce: 50, later: 0, atMost: 900 },
  {
    what: "after 100, and a few in each hour since",
    callers: 4000,
    atOnce: 100,
    later: 40,
    atMost: 450,
  },
])("takes little memory, $what", async ({ callers, atOnce, later, atMost }) => {
  const openHourly = () => defineLimits({ perUser: rate(100, { hours: 1 }) });
  const takeForAll = async (limits: ReturnType<typeof openHourly>) => {
    for (let i = 0; i < callers; i++) void (await limits.take({ perUser: `user-${i}` })).ok;
  };
  // What the first requests of a process leave behind belongs to no caller.
  await takeForAll(openHourly());
  const limits = openHourly();
  const before = readUsedMemory();
  for (let i = 0; i < atOnce; i++) {
    vi.setSystemTime(Date.now() + 1);
    await takeForAll(limits);
  }
  for (let i = 0; i < later; i++) {
    vi.setSystemTime(Date.now() + 20 * MINUTE);
    await takeForAll(limits);
  }
  const used = await readUsedSince(before, atMost * callers);
  expect(used / callers).toBeLessThanOrEqual(atMost);
});

it("tells no store what its callers are called, nor what an app has made out of `memory()`", async () => {
  const changed = memory();
  const check = vi.spyOn(changed, "check");
  const store = new BreakableStore();
  for (const each of [store, changed]) {
    const limits = defineLimits(
      { perUser: rate(5, { minutes: 1 }), open: concurrency(5) },
      { store: each },
    );
    void (await limits.run({ perUser: "ada@example.com", open: "ada@example.com" }, () => 1)).ok;
    void (await limits.take({ perUser: "ada@example.com" })).ok;
  }
  const keys = check.mock.calls.flatMap(([{ limits }]) => limits.map(({ key }) => key));
  expect(keys).toHaveLength(3);
  expect(store.keys.size).toBe(2);
  expect([...store.keys, ...keys].filter((key) => /ada|example/.test(key))).toEqual([]);
});

it("asks the store in the order in which the requests came, with many limits and with one", async () => {
  const store = new BreakableStore();
  const limits = defineLimits(
    { a: rate(50, { minutes: 1 }), b: rate(60, { minutes: 1 }), c: rate(70, { minutes: 1 }) },
    { store },
  );
  const asked = [
    limits.take({ a: "x", b: "x", c: "x" }),
    limits.take({ a: "x" }),
    limits.take({ b: "x", c: "x" }),
    limits.take({ c: "x" }),
  ];
  for (const answer of await Promise.all(asked)) expect(answer.ok).toBe(true);
  expect(store.checks.map(({ limits: { length } }) => length)).toEqual([3, 1, 2, 1]);
});

it("counts two limits of the same size apart", async () => {
  const store = new BreakableStore();
  const limits = defineLimits(
    { reads: rate(5, { minutes: 1 }), writes: rate(5, { minutes: 1 }) },
    { store },
  );
  void (await limits.take({ reads: "ada" })).ok;
  expect(await limits.inspect({ reads: "ada", writes: "ada" })).toMatchObject({
    reads: { left: 4 },
    writes: { left: 5 },
  });
  void (await limits.take({ writes: "ada" })).ok;
  expect(store.keys.size).toBe(2);
});

it("counts two limiters of one process apart when nobody gave them a store or a name", async () => {
  const createLimits = () =>
    defineLimits({ emails: rate(1, { minutes: 1 }) }, { log: () => undefined });
  const [one, other] = [createLimits(), createLimits()];
  expect((await one.take({ emails: "ada" })).ok).toBe(true);
  expect((await other.take({ emails: "ada" })).ok).toBe(true);
  expect((await one.take({ emails: "ada" })).ok).toBe(false);
});

it("can't push out its count at one limiter by names at another that shares its memory", async () => {
  const store = memory({ maxCallers: 100 });
  const notices: Notice[] = [];
  const open = (name: string, period: { minutes: number } | { days: number }) =>
    defineLimits(
      { signIns: failures(5, period) },
      { store, name, log: (notice) => void notices.push(notice) },
    );
  const [admin, site] = [open("admin", { minutes: 15 }), open("site", { days: 1 })];
  const failed = () => true;
  for (let i = 0; i < 4; i++) await admin.run({ signIns: "root" }, () => 0, { failed });
  for (let i = 0; i < 101; i++) await site.run({ signIns: `visitor ${i}` }, () => 0, { failed });
  expect((await admin.inspect({ signIns: "root" })).signIns?.left).toBe(1);
  // And only the one whose counts were dropped is told.
  expect(notices.map(({ code, limiter }) => [code, limiter])).toEqual([["STORE_FORGETS", "site"]]);
});

it("counts two limiters, and two kinds of limit with one name, apart", async () => {
  const store = new BreakableStore();
  const web = defineLimits({ perUser: rate(1, { minutes: 1 }) }, { store, name: "web" });
  const jobs = defineLimits({ perUser: rate(1, { minutes: 1 }) }, { store, name: "jobs" });
  const open = defineLimits(
    { perUser: concurrency(1) },
    { store: store.forOtherProcess(), name: "web" },
  );
  expect((await web.take({ perUser: "ada" })).ok).toBe(true);
  expect((await jobs.take({ perUser: "ada" })).ok).toBe(true);
  expect((await open.run({ perUser: "ada" }, () => 1)).ok).toBe(true);
  // A store may look at nothing but the key.
  expect(store.keys.size).toBe(3);
});

describe("two limiters of one name", () => {
  const createFor = (store: Store, name = "api") =>
    defineLimits({ perUser: rate(1, { minutes: 1 }) }, { store, name });
  const now = { within: { seconds: 0 } };

  /** A store for each of these apps, all of them on one client. */
  function openShared(...apps: string[]): readonly Store[] {
    const client = {};
    return apps.map((name) =>
      Object.assign(new BreakableStore(), { keptIn: () => ({ client, name }) }),
    );
  }

  /** The same store twice, as an app hands it on that looks at its calls. */
  function wrapTwice(store: Store): readonly Store[] {
    const get = (_: Store, name: keyof Store) => {
      const value = store[name];
      return typeof value === "function" ? value.bind(store) : value;
    };
    return [new Proxy(store, { get } as object), new Proxy(store, { get } as object)];
  }

  it.each([
    { where: "in one store", stores: Array<Store>(2).fill(memory()) },
    { where: "in one memory() behind two wrappers", stores: wrapTwice(memory()) },
    { where: "in two stores for one app on one client", stores: openShared("shop", "shop") },
  ])("can't count $where, until the first is closed", async ({ stores }) => {
    const [store, same] = stores as [Store, Store];
    const first = createFor(store);
    createFor(same, "jobs");
    const again = () => createFor(same);
    expect(again).toThrow('Two sets of limits called "api" would use the same counts');
    await first.close(now);
    const second = again();
    await first.close(now);
    expect(again).toThrow(LimitError);
    await second.close(now);
  });

  it.each([
    { where: "stores of their own", stores: [memory(), memory(), new BreakableStore()] },
    { where: "two apps on one client", stores: openShared("shop", "blog") },
    { where: "one app on two clients", stores: [...openShared("shop"), ...openShared("shop")] },
  ])("can count in $where", ({ stores }) => {
    for (const store of stores) expect(() => createFor(store)).not.toThrow();
  });
});
