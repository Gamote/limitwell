import { spawnSync } from "node:child_process";
import { inspect as print } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adapterOf } from "../src/adapter.ts";
import {
  Burst,
  concurrency,
  type Decision,
  defineLimits,
  Every,
  failures,
  type LimitsOptions,
  memory,
  NoConnection,
  type Notice,
  NoticeCode,
  OverLimit,
  Override,
  quota,
  rate,
  StoreDown,
  skip,
} from "../src/index.ts";
import { Notices } from "../src/reports/notices.ts";
import type { StoreNotice } from "../src/store.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { follow, HOUR, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";

moveTimeByHand();
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function openLimits(options: LimitsOptions = {}) {
  const notices: Notice[] = [];
  const decisions: Decision[] = [];
  const limits = defineLimits(
    {
      perUser: rate(1, { minutes: 1 }),
      perTeam: rate(1, { minutes: 1 }),
      watched: rate(1, { minutes: 1 }, { overLimit: OverLimit.LOG_ONLY }),
      open: concurrency(1, { overLimit: { waitUpTo: { seconds: 5 } } }),
    },
    {
      log: (notice) => void notices.push(notice),
      observe: [{ decision: (decision) => void decisions.push(decision) }],
      ...options,
    },
  );
  const take = limits.take as (who: object) => Promise<{ ok: boolean }>;
  return { limits, take, notices, decisions, codes: () => notices.map(({ code }) => code) };
}

describe("a notice", () => {
  it("is written at once and then once an hour with how many there were, for each limit on its own", async () => {
    const seen: Notice[] = [];
    const { take, notices } = openLimits({
      observe: [{ notice: (notice) => void seen.push(notice) }],
    });
    for (let i = 0; i < 100; i++) await take({ perUser: undefined });
    await take({ watched: undefined });
    expect(notices.map(({ limit, count }) => [limit, count])).toEqual([
      ["perUser", 1],
      ["watched", 1],
    ]);
    await pass(HOUR);
    await take({ perUser: undefined });
    expect(notices.at(-1)).toMatchObject({ limit: "perUser", count: 100 });
    expect(seen.filter(({ code }) => code === "CALLER_MISSING")).toHaveLength(102);
  });

  it("is written for each route on its own, so that a health check doesn't use it up", async () => {
    const { limits, notices } = openLimits();
    for (const route of ["GET /health", "GET /health", "POST /orders"]) {
      const at = { signal: new AbortController().signal, route };
      void (await adapterOf(limits).hold({ perUser: undefined as never }, at)).ok;
    }
    expect(notices.map(({ code, route }) => [code, route])).toEqual([
      ["CALLER_MISSING", "GET /health"],
      ["CALLER_MISSING", "POST /orders"],
    ]);
  });

  it("says after an hour how many there were, also when no observer has heard of them", async () => {
    const { take, notices } = openLimits({ observe: [] });
    for (let i = 0; i < 100; i++) await take({ perUser: undefined });
    await pass(HOUR);
    await take({ perUser: undefined });
    expect(notices.map(({ code, count }) => [code, count])).toEqual([
      ["CALLER_MISSING", 1],
      ["ANSWER_NOT_READ", 1],
      ["CALLER_MISSING", 100],
    ]);
  });

  it("is written for each thing that a store says, although all of them have one code", async () => {
    let say: StoreNotice = () => undefined;
    const store = Object.assign(new BreakableStore(), {
      onNotice: (tell: StoreNotice) => {
        say = tell;
      },
    });
    const { notices } = openLimits({ store });
    for (const what of ["it drops counts when it is full", "it lost its counts"]) {
      say(what);
      say(what);
    }
    say("it drops counts when it is full");
    await pass(2 * MINUTE);
    expect(notices.map(({ code, message }) => [code, message.split(": ")[1]])).toEqual([
      ["STORE_FORGETS", "it drops counts when it is full"],
      ["STORE_FORGETS", "it lost its counts"],
    ]);
  });

  it("says whose it is, what happened, where and why, in one line on the console when there is no log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const limits = defineLimits({
      perUser: rate(
        () => {
          throw new Error("no such team");
        },
        { minutes: 1 },
        { fallback: 7 },
      ),
    });
    await adapterOf(limits).hold(
      { perUser: "ada" },
      { signal: new AbortController().signal, route: "GET /orders" },
    );
    expect(warn.mock.calls).toEqual([
      [
        'limitwell SIZE_UNUSABLE at "perUser" on GET /orders: the function for the limit threw, so the fallback of 7 holds: no such team',
      ],
    ]);
  });

  it("says at the end of the line on the console how many there were since the last one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const watched = rate(1, { minutes: 1 }, { overLimit: OverLimit.LOG_ONLY });
    const limits = defineLimits({ watched });
    for (const waitMs of [0, HOUR]) {
      await pass(waitMs);
      for (let i = 0; i < 100; i++) void (await limits.take({ watched: "ada" })).ok;
    }
    const ends = warn.mock.calls.map(([line]) => String(line).split("would not have passed")[1]);
    expect(ends).toEqual(["", " (99 times since the last line)"]);
  });

  it("names the set of limits when the app gave it a name", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const name of [undefined, "login"]) {
      const store = new BreakableStore();
      store.network = Network.FAILS;
      const limits = defineLimits({ perUser: rate(1, { minutes: 1 }) }, { name, store });
      void (await limits.take({ perUser: "ada" })).ok;
      adapterOf(limits).notice({ code: NoticeCode.NOT_USED, limit: "perUser", message: "unused" });
    }
    const said = warn.mock.calls.map(([message]) => String(message).split(": ")[0]);
    expect(said).toEqual([
      "limitwell STORE_DOWN",
      'limitwell NOT_USED at "perUser"',
      'limitwell STORE_DOWN in "login"',
      'limitwell NOT_USED at "perUser" in "login"',
    ]);
  });

  it.each([
    ["an error", new Error("READONLY"), "READONLY"],
    ["a text", "READONLY", "READONLY"],
    [
      "an error of several connections",
      Object.assign(new AggregateError([]), { code: "ECONNREFUSED" }),
      "AggregateError ECONNREFUSED",
    ],
    ["an error without a text", new TypeError(), "TypeError"],
    ["an error with a very long text", new Error("x".repeat(100_000)), "x".repeat(1000)],
    [
      "an error whose message is no text",
      Object.assign(new Error(), { message: { a: 1 } }),
      "an object",
    ],
    ["an object without a text", Object.create(null), "an object"],
    [
      "an error of several lines, as what a caller sent may have some",
      new Error("no such team: a\r\n[ERROR] full\u0085\u009b2K\u2028"),
      "no such team: a\\r\\n[ERROR] full\\u0085\\u009b2K\\u2028",
    ],
  ])("ends with what was thrown: %s", async (_, thrown, text) => {
    const store = new BreakableStore();
    store.check = () => Promise.reject(thrown);
    const { take, notices } = openLimits({ store });
    void (await take({ perUser: "ada" })).ok;
    expect(notices.map(({ message }) => message.split("until it is back: ")[1])).toEqual([text]);
    expect(notices[0]?.error).toBe(thrown);
  });

  const fullDisk = () => new Error("The disk is full");
  const throws = () => {
    throw fullDisk();
  };
  it.each([
    { what: "the log of the app throws", options: { log: throws } },
    { what: "the log of the app rejects", options: { log: () => Promise.reject(fullDisk()) } },
    { what: "the log of the framework throws", options: { log: undefined }, frameworkLog: throws },
  ])("goes to the console when $what", async ({ options, frameworkLog }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { limits, take } = openLimits(options);
    if (frameworkLog !== undefined) adapterOf(limits).useLog(frameworkLog);
    expect((await take({ perUser: undefined })).ok).toBe(true);
    await pass(0);
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(/^limitwell CALLER_MISSING at "perUser"/)],
    ]);
  });

  it("changes no answer when the console fails too", async () => {
    vi.spyOn(console, "warn").mockImplementation(throws);
    for (const log of [undefined, throws])
      expect((await openLimits({ log }).take({ perUser: undefined })).ok).toBe(true);
  });

  it("goes to the log of the framework when the app named none", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const limits = defineLimits({ perUser: rate(1, { minutes: 1 }) });
    const framework: Notice[] = [];
    adapterOf(limits).useLog((notice) => void framework.push(notice));
    void (await limits.take({ perUser: "undefined" })).ok;
    expect(framework).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    {
      where: "a production",
      go: () => vi.stubEnv("NODE_ENV", "production"),
      says: "Pass a store that they share",
    },
    {
      where: "Cloudflare Workers",
      go: () => vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" }),
      says: "Use Cloudflare's own limits there",
    },
  ])(
    "tells $where that counts in memory without having said so, with the first request",
    async ({ go, says }) => {
      go();
      const unasked = openLimits();
      expect(unasked.codes()).toEqual([]);
      await unasked.take({ perUser: "ada" });
      expect(unasked.notices).toMatchObject([
        { code: "MEMORY_IN_PRODUCTION", message: expect.stringContaining(says) },
      ]);
      const asked = openLimits({ store: memory() });
      await asked.take({ perUser: "ada" });
      expect(asked.codes()).toEqual([]);
    },
  );

  it.each([
    ["with an observer", {}],
    ["when nobody observes", { observe: [] }],
  ])("is told of a log-only limit that would have refused, %s", async (_, options) => {
    const { take, notices } = openLimits(options);
    for (let i = 0; i < 3; i++) expect((await take({ watched: "ada" })).ok).toBe(true);
    expect(notices.map(({ code, limit }) => [code, limit])).toEqual([["WOULD_REFUSE", "watched"]]);
  });

  it("doesn't look for a production where Deno would have to ask for that", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubGlobal("Deno", { permissions: { querySync: () => ({ state: "prompt" }) } });
    const { take, codes } = openLimits();
    await take({ perUser: "ada" });
    expect(codes()).toEqual([]);
  });
});

describe("what a store tells its limiters", () => {
  const LOST = "it lost its counts";

  function openStore() {
    const store = Object.assign(new BreakableStore(), {
      told: 0,
      say: (() => undefined) as StoreNotice,
      onNotice: (tell: StoreNotice) => {
        store.told++;
        store.say = tell;
      },
      finds: [] as readonly string[],
      asked: 0,
      findNotices: async () => {
        store.asked++;
        if (store.network !== Network.UP) throw new NoConnection("gone");
        return store.finds;
      },
    });
    const open = (name: string) => {
      const { limits, take, notices } = openLimits({ store, name });
      const heard = () => notices.map(({ limit, message }) => [limit, message.split(": ").at(-1)]);
      let callers = 0;
      return { limits, heard, take: () => take({ perUser: `caller ${++callers}` }) };
    };
    return { store, open };
  }

  it("reaches all that are open, or only the one that it is about", async () => {
    const { store, open } = openStore();
    const [api, jobs, closed] = [open("api"), open("jobs"), open("closed")];
    await closed.limits.close({ within: { seconds: 0 } });
    store.say(LOST);
    store.say("it dropped a count", { limiter: "api", limit: "perUser" });
    store.say("it dropped a count", { limiter: "closed", limit: "perUser" });
    expect(api.heard()).toEqual([
      [undefined, LOST],
      ["perUser", "it dropped a count"],
    ]);
    expect(jobs.heard()).toEqual([[undefined, LOST]]);
    expect(closed.heard()).toEqual([]);
    expect(store.told).toBe(1);
  });

  it("is asked for after the first answer, by one of them for all", async () => {
    const { store, open } = openStore();
    store.finds = [LOST, "it drops counts when it is full"];
    const [api, jobs] = [open("api"), open("jobs")];
    await pass(MINUTE);
    expect(store.asked).toBe(0);
    for (const { take } of [api, jobs, api]) await take();
    await pass(0);
    expect(store.asked).toBe(1);
    for (const { heard } of [api, jobs])
      expect(heard()).toEqual(store.finds.map((message) => [undefined, message]));
  });

  it("is asked for again for a limiter that comes later, and when the store is back, but not after one slow answer", async () => {
    const { store, open } = openStore();
    const api = open("api");
    await api.take();
    const late = open("late");
    await api.take();
    store.answersAfterMs = 2 * store.deadlineMs;
    const slow = api.take();
    await pass(2 * store.deadlineMs);
    await slow;
    store.answersAfterMs = 0;
    await api.take();
    expect(store.asked).toBe(2);
    store.network = Network.NO_CONNECTION;
    await api.take();
    store.network = Network.UP;
    store.finds = [LOST];
    await pass(SECOND);
    await api.take();
    await pass(SECOND);
    expect(store.asked).toBe(3);
    expect(late.heard()).toEqual([[undefined, LOST]]);
  });

  it("is asked for when the store is back for one of them, also if another had an answer in between", async () => {
    const { store, open } = openStore();
    const [api, jobs] = [open("api"), open("jobs")];
    await api.take();
    store.network = Network.NO_CONNECTION;
    await api.take();
    store.network = Network.UP;
    await jobs.take();
    store.network = Network.NO_CONNECTION;
    await pass(SECOND);
    await api.take();
    store.network = Network.UP;
    store.finds = [LOST];
    await pass(SECOND);
    await api.take();
    await pass(0);
    expect(jobs.heard()).toEqual([[undefined, LOST]]);
  });

  it.each([
    { why: "the connection was gone", error: new NoConnection("gone"), times: 5 },
    { why: "of anything else, which would fail each time", error: new Error("denied"), times: 1 },
  ])(
    "is asked for $times times at 5 answers when it fails because $why, and the store counts all the same",
    async ({ error, times }) => {
      const { store, open } = openStore();
      const api = open("api");
      const findNotices = vi.fn(async () => Promise.reject(error));
      Object.assign(store, { findNotices });
      for (let i = 0; i < 5; i++) await api.take();
      expect(findNotices).toHaveBeenCalledTimes(times);
      expect(api.heard()).toEqual([]);
      findNotices.mockResolvedValue([LOST] as never);
      open("late");
      await api.take();
      await pass(0);
      expect(api.heard()).toEqual([[undefined, LOST]]);
    },
  );

  it("is heard also when it comes later than any request would wait, and nobody asks again meanwhile", async () => {
    const { store, open } = openStore();
    const api = open("api");
    const findNotices = vi.fn(
      () =>
        new Promise<readonly string[]>((resolve) =>
          setTimeout(() => resolve([LOST]), 10 * store.deadlineMs),
        ),
    );
    Object.assign(store, { findNotices });
    for (let i = 0; i < 3; i++) await api.take();
    expect(findNotices).toHaveBeenCalledOnce();
    await pass(10 * store.deadlineMs);
    expect(api.heard()).toEqual([[undefined, LOST]]);
  });
});

describe("an answer at which nobody looks", () => {
  it.each(["take", "run", "hold"] as const)("is reported after ten seconds: %s", async (asked) => {
    const { limits, codes } = openLimits();
    const ask = async () => {
      if (asked === "take") return limits.take({ perUser: "ada" });
      return asked === "run"
        ? limits.run({ perUser: "ada" }, () => 1)
        : limits.hold({ perUser: "ada" });
    };
    for (let i = 0; i < 2; i++) await ask();
    await pass(9 * SECOND);
    void (await limits.take({ perTeam: "ada" })).ok;
    expect(codes()).toEqual([]);
    await pass(12 * SECOND);
    expect(codes()).toEqual(["ANSWER_NOT_READ"]);
  });

  it("isn't reported once somebody has read it, and printing it isn't reading", async () => {
    const { limits, codes } = openLimits();
    void (await limits.take({ perUser: "ada" })).ok;
    await pass(30 * SECOND);
    expect(codes()).toEqual([]);
    const answer = await limits.take({ perUser: "bob" });
    expect(print(answer)).toContain("ok: true");
    await pass(30 * SECOND);
    expect(codes()).toEqual(["ANSWER_NOT_READ"]);
  });

  it("is looked for at the first hundred of each limit and each function, and then at one of about a hundred", async () => {
    const { limits, take, notices } = openLimits();
    /** Forgets the next answer and waits, and says what is reported of it. */
    const forget = async (ask: () => Promise<unknown>) => {
      const before = notices.length;
      await ask();
      await pass(12 * SECOND);
      void (await limits.take({ perTeam: "eve" })).ok;
      // Then it would be reported once more.
      await pass(HOUR);
      return notices
        .slice(before)
        .map(({ message }) => /answer of (\w+)|(didn't run)/.exec(message)?.[0]);
    };
    const takeAndLook = async (times: number) => {
      for (let i = 0; i < times; i++) void (await take({ perUser: "ada" })).ok;
    };
    await takeAndLook(99);
    expect(await forget(() => take({ perUser: "ada" }))).toEqual(["answer of take"]);
    expect(await forget(() => take({ perUser: "ada" }))).toEqual([]);
    await takeAndLook(101);
    expect(await forget(() => take({ perUser: "ada" }))).toEqual(["answer of take"]);
    expect(await forget(() => take({ perUser: "ada" }))).toEqual([]);

    void (await limits.take({ perUser: "ada" })).ok;
    expect(await forget(() => limits.run({ perUser: "ada" }, () => 1))).toEqual(["didn't run"]);
    void (await limits.take({ perUser: "ada" })).ok;
    expect(await forget(() => limits.hold({ perUser: "ada" }))).toEqual(["answer of hold"]);
    expect(await forget(() => take({ perTeam: "bob" }))).toEqual(["answer of take"]);
  });

  it("is looked for at each limit of a question, also at one that is named behind others", async () => {
    const { take, notices } = openLimits();
    for (let i = 0; i < 100; i++) void (await take({ perUser: "ada" })).ok;
    await take({ perUser: "ada", perTeam: "bob" });
    await pass(30 * SECOND);
    expect(notices.map(({ code, limit }) => [code, limit])).toEqual([
      ["ANSWER_NOT_READ", "perTeam"],
    ]);
  });

  it.each([1, 3, 4, 9])(
    "is found late too where one place of an app forgets it, and %i others that don't take turns with it",
    async (others) => {
      const { take, codes } = openLimits();
      const takeAndLook = async (times: number) => {
        for (let i = 0; i < times; i++) void (await take({ perUser: "ada" })).ok;
      };
      await takeAndLook(200);
      for (let i = 0; i < 101; i++) {
        await takeAndLook(others);
        await take({ perUser: "ada" });
      }
      await pass(12 * SECOND);
      expect(codes()).toContain("ANSWER_NOT_READ");
    },
  );

  it("isn't reported where no limit could have refused", async () => {
    const { take, codes } = openLimits();
    for (const who of [{ watched: "ada" }, { perUser: skip }, { watched: "bob", perTeam: skip }])
      await take(who);
    await pass(30 * SECOND);
    expect(codes()).toEqual([]);
  });

  it.each([
    ["ends without having looked", "", true],
    [
      "closes its limits without having looked",
      "await limits.close({ within: { seconds: 1 } });",
      true,
    ],
    ["looked", "void answer.ok;", false],
    ["ends with an error", "process.exitCode = 1;", false],
  ])("is reported at the end of a script that %s", (_, then, isReported) => {
    const { stderr } = runScript(
      `const limits = defineLimits({ perUser: rate(1, { minutes: 1 }) }); const answer = await limits.take({ perUser: "ada" }); ${then}`,
    );
    expect(stderr.includes("ANSWER_NOT_READ")).toBe(isReported);
    expect(stderr).not.toContain("Error");
  });
});

describe("a `failed` that calls no result a failure", () => {
  type Failed = (result: unknown, error: unknown) => boolean;

  /** Each result is what the work answers, and an error is thrown. */
  function openSignIns(failed: Failed) {
    const notices: Notice[] = [];
    const limits = defineLimits(
      { open: concurrency(100), signIns: failures(100, { hours: 1 }) },
      { store: memory(), log: (notice) => void notices.push(notice) },
    );
    const signIn = async (result: unknown, times = 1, signIns: string | typeof skip = "ada") => {
      const work = async () => {
        if (result instanceof Error) throw result;
        return result;
      };
      for (let i = 0; i < times; i++)
        await limits.run({ open: "ada", signIns }, work, { failed }).catch(() => undefined);
    };
    return { signIn, notices };
  }
  class WrongPassword extends Error {}
  const isNothing: Failed = (result) => !result;
  const hasThrown: Failed = (_, error) => error !== undefined;

  it.each<{ what: string; failed: Failed; before?: readonly unknown[]; no: unknown; says: RegExp }>(
    [
      {
        what: "ok: false",
        failed: isNothing,
        no: { ok: false },
        says: /`ok: false`.*!result\.ok`$/,
      },
      {
        what: "ok: false, also after an error",
        failed: isNothing,
        before: [new Error("no database")],
        no: { ok: false },
        says: /!result\.ok`$/,
      },
      {
        what: "success: false",
        failed: isNothing,
        no: { success: false, error: "wrong" },
        says: /`success: false`.*!result\.success`$/,
      },
      {
        what: "false",
        failed: hasThrown,
        before: [true],
        no: false,
        says: /such as false,.*!result`$/,
      },
      {
        what: "null",
        failed: (key) => key === undefined,
        before: [{ id: 1 }],
        no: null,
        says: /such as null,.*!result`$/,
      },
      {
        what: "undefined",
        failed: (key) => key === null,
        before: [{ id: 1 }],
        no: undefined,
        says: /such as undefined,.*!result`$/,
      },
      {
        what: "undefined, also after an error that was no wrong password",
        failed: (_, error) => error instanceof WrongPassword,
        before: [new Error("no database"), { id: 1 }],
        no: undefined,
        says: /!result`$/,
      },
    ],
  )("is reported at the 20th result that is $what", async ({ failed, before = [], no, says }) => {
    const { signIn, notices } = openSignIns(failed);
    for (const result of before) await signIn(result);
    await signIn(no, 19);
    expect(notices).toEqual([]);
    await signIn(no);
    expect(notices).toMatchObject([
      { code: "FAILURE_NOT_SEEN", limit: "signIns", message: expect.stringMatching(says) },
    ]);
  });

  const expired = { ok: false, reason: "expired" };

  it.each<{ what: string; failed: Failed; results: readonly unknown[] }>([
    {
      what: "has called one a failure",
      failed: (result) => (result as { reason?: string }).reason === "wrong",
      results: [{ ok: false, reason: "wrong" }, expired],
    },
    { what: "is about work that answers nothing", failed: hasThrown, results: [undefined] },
    {
      what: "has called an error a failure, and a result can be empty",
      failed: hasThrown,
      results: [new WrongPassword(), { id: 1 }, null],
    },
    { what: "asks whether it was wrong", failed: (isWrong) => isWrong === true, results: [false] },
    { what: "is about good results", failed: isNothing, results: [{ ok: true }, true] },
    {
      what: "tells other errors from a wrong password",
      failed: (_, error) => error instanceof WrongPassword,
      results: [new Error("no database")],
    },
  ])("isn't reported when it $what", async ({ failed, results }) => {
    const { signIn, notices } = openSignIns(failed);
    for (const result of results) await signIn(result, 40);
    expect(notices).toEqual([]);
  });

  it("counts results that say no apart from those that are only empty", async () => {
    const { signIn, notices } = openSignIns(hasThrown);
    await signIn(undefined, 40);
    await signIn(expired, 19);
    expect(notices).toEqual([]);
    await signIn(expired);
    expect(notices).toMatchObject([{ message: expect.stringContaining("ended 20 times") }]);
  });

  it("is looked for without reading an answer in place of the app", async () => {
    const { signIn, notices } = openSignIns(isNothing);
    const { limits, codes } = openLimits();
    await signIn(await limits.take({ perUser: "ada" }));
    await pass(12 * SECOND);
    void (await limits.take({ perTeam: "ada" })).ok;
    expect(codes()).toEqual(["ANSWER_NOT_READ"]);
    await signIn(new Response(null, { status: 401 }), 20);
    expect(notices).toMatchObject([{ code: "FAILURE_NOT_SEEN" }]);
  });

  it("isn't looked for where no limit counts failures, and a result that can't be read changes nothing", async () => {
    const { signIn, notices } = openSignIns(isNothing);
    await signIn({ ok: false }, 40, skip);
    class Unloaded {
      get ok(): boolean {
        throw new Error("not loaded");
      }
    }
    const unreadable = new Unloaded();
    await signIn(unreadable, 40);
    expect(notices).toEqual([]);
    const limits = defineLimits({ signIns: failures(5, { hours: 1 }) }, { store: memory() });
    const asked = limits.run({ signIns: "ada" }, () => unreadable, { failed: isNothing });
    expect(await asked).toMatchObject({ ok: true });
  });
});

/** In a process of its own. The time only ends one that hangs, a little before Vitest would. */
function runScript(script: string) {
  const entry = new URL(`../${process.env["PACKAGE_ENTRY"]}`, import.meta.url).href;
  const code = `import { defineLimits, Override, rate } from ${JSON.stringify(entry)};\n${script}`;
  const args = ["--no-warnings", "--import", resolver(), "--input-type=module", "-e", code];
  return spawnSync(process.execPath, args, { encoding: "utf8", timeout: 50_000 });
}

/** Lets Node find `./file.ts` where the source says `./file.js`. */
function resolver(): string {
  const hooks = `import { registerHooks } from "node:module";
    registerHooks({ resolve: (name, context, next) => next(context.parentURL?.endsWith(".ts") ? name.replace(/\\.js$/, ".ts") : name, context) });`;
  return `data:text/javascript,${encodeURIComponent(hooks)}`;
}

describe("an observer", () => {
  it("gets one decision for each request, with what each limit did", async () => {
    const { limits, decisions } = openLimits();
    const who = { perUser: "ada", watched: "ada" };
    for (let i = 0; i < 2; i++) void (await limits.take({ ...who, perUser: `user ${i}` })).ok;
    void (await limits.take({ perUser: "user 0", watched: skip })).ok;
    expect(decisions).toMatchObject([
      {
        limiter: "limits",
        ok: true,
        limits: [
          { name: "perUser", outcome: "PASSED", who: "user 0", cost: 1 },
          { outcome: "PASSED" },
        ],
      },
      { ok: true, limits: [{ outcome: "PASSED" }, { name: "watched", outcome: "WOULD_REFUSE" }] },
      {
        ok: false,
        reason: "OVER_LIMIT",
        limits: [
          { outcome: "REFUSED", state: { size: 1, left: 0 } },
          { name: "watched", outcome: "SKIPPED" },
        ],
      },
    ]);
  });

  it("is told of every limit that was full when a request was refused", async () => {
    const decisions: Decision[] = [];
    const limits = defineLimits(
      {
        perMinute: rate(1, { minutes: 1 }),
        perHour: rate(1, { hours: 1 }),
        perDay: rate(5, { days: 1 }),
      },
      { observe: [{ decision: (decision) => void decisions.push(decision) }] },
    );
    const who = { perMinute: "ada", perHour: "ada", perDay: "ada" };
    for (let i = 0; i < 2; i++) void (await limits.take(who)).ok;
    const outcomes = decisions[1]?.limits.map(({ outcome }) => outcome);
    expect(outcomes).toEqual(["REFUSED", "REFUSED", "PASSED"]);
  });

  it("hears nothing about limits that had no say in a refusal", async () => {
    const decisions: Decision[] = [];
    const limits = defineLimits(
      {
        perUser: rate(9, { minutes: 1 }),
        tokens: rate(9, { minutes: 1 }, { counts: "tokens" }),
        perTeam: rate(9, { minutes: 1 }),
      },
      { log: () => undefined, observe: [{ decision: (made) => void decisions.push(made) }] },
    );
    const who = { perUser: "ada", tokens: "ada", perTeam: "ada" };
    void (await limits.take(who, { cost: { tokens: Number.NaN } })).ok;
    void (await limits.take(who, { cost: { tokens: 1 }, signal: AbortSignal.abort() })).ok;
    await limits.close({ within: { seconds: 0 } });
    void (await limits.take(who, { cost: { tokens: 1 } })).ok;
    expect(
      decisions.map(({ reason, limits }) => [
        reason,
        limits.map(({ name, outcome }) => `${name} ${outcome}`),
      ]),
    ).toEqual([
      ["BAD_COST", ["tokens REFUSED"]],
      ["CALLER_LEFT", []],
      ["CLOSING", []],
    ]);
  });

  it("hears of each limit that isn't for a caller, also behind a cost that can't be used", async () => {
    const decisions: Decision[] = [];
    const allowed = {
      perUser: rate(9, { minutes: 1 }),
      tokens: rate(9, { minutes: 1 }, { counts: "tokens" }),
      perTeam: rate(9, { minutes: 1 }),
    };
    const observe = [{ decision: (made: Decision) => void decisions.push(made) }];
    const limits = defineLimits(allowed, { log: () => undefined, observe });
    const who = { perUser: skip, tokens: "ada", perTeam: skip };
    for (const tokens of [1, Number.NaN]) void (await limits.take(who, { cost: { tokens } })).ok;
    const skipped = ["perUser SKIPPED", "perTeam SKIPPED"];
    expect(
      decisions.map(({ limits }) => limits.map(({ name, outcome }) => `${name} ${outcome}`)),
    ).toEqual([
      ["tokens PASSED", ...skipped],
      ["tokens REFUSED", ...skipped],
    ]);
  });

  it("gets no time in the store for memory(), whether a request waits or not", async () => {
    // Time goes on with each look at the clock, so that whatever is measured is more than 0.
    const readClock = performance.now.bind(performance);
    let looks = 0;
    vi.spyOn(performance, "now").mockImplementation(() => readClock() + ++looks / 1000);
    const { limits, decisions } = openLimits();
    void (await limits.take({ perUser: "ada" })).ok;
    const first = follow(limits.hold({ open: "ada" }));
    await pass(20);
    const second = follow(limits.hold({ open: "ada" }));
    await pass(980);
    if (first.answer?.ok) void first.answer.end();
    await pass(100);
    expect(second.answer?.ok).toBe(true);
    expect(
      decisions.map(({ waitedMs, storeMs }) => ({ hasWaited: waitedMs > 0, storeMs })),
    ).toEqual([
      { hasWaited: false, storeMs: 0 },
      { hasWaited: false, storeMs: 0 },
      { hasWaited: true, storeMs: 0 },
    ]);
  });

  it("gets no time in the store while that is left alone, since nobody asks it", async () => {
    // Time goes on with each look at the clock, so that whatever is measured is more than 0.
    const readClock = performance.now.bind(performance);
    let looks = 0;
    vi.spyOn(performance, "now").mockImplementation(() => readClock() + ++looks / 1000);
    const store = new BreakableStore();
    const { limits, decisions } = openLimits({ store });
    store.network = Network.NO_CONNECTION;
    // The first finds out that the store is away.
    for (const _ of [1, 2, 3]) void (await limits.take({ perUser: "ada" })).ok;
    expect(store.calls).toHaveLength(1);
    const held = [1, 2].map(() => follow(limits.hold({ open: "ada" })));
    await pass(100);
    expect(held[0]?.answer?.ok).toBe(true);
    // The second waits, so this one only looks whether another limit refuses it.
    void (await limits.hold({ open: "ada", perUser: "ada" })).ok;
    expect(decisions.map(({ storeMs }) => storeMs > 0)).toEqual([true, false, false, false, false]);
  });

  it("gets how long a request waited, and how much of it the store took", async () => {
    const store = new BreakableStore();
    store.answersAfterMs = 10;
    const { limits, decisions } = openLimits({ store });
    const first = follow(limits.hold({ open: "ada" }));
    await pass(20);
    const second = follow(limits.hold({ open: "ada" }));
    await pass(980);
    if (first.answer?.ok) void first.answer.end();
    await pass(100);
    expect(second.answer?.ok).toBe(true);
    expect(decisions[0]).toMatchObject({ waitedMs: 0, storeMs: 10 });
    expect(decisions[1]?.limits[0]?.outcome).toBe("WAITED");
    expect(decisions[1]?.waitedMs).toBeGreaterThan(900);
    expect(decisions[1]?.storeMs).toBeLessThan(100);
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("from the observer");
      },
      "from the observer",
    ],
    [
      "rejects",
      async () => {
        throw new Error("from the observer");
      },
      "from the observer",
    ],
    [
      "throws something without a text",
      () => {
        throw Object.create(null);
      },
      "an object",
    ],
  ])("that %s changes no decision, and is reported", async (_, fails, why) => {
    const observer = { decision: fails, notice: fails, start: fails, ended: fails };
    const { limits, notices } = openLimits({ observe: [observer as object] });
    expect((await limits.run({ perUser: "ada", open: "ada" }, () => 1)).ok).toBe(true);
    await pass(0);
    expect(notices).toMatchObject([
      {
        code: "CALLBACK_FAILED",
        message: expect.stringContaining(`No decision depends on it: ${why}`),
        error: expect.anything(),
      },
    ]);
    expect((await limits.inspect({ open: "ada" })).open?.left).toBe(1);
  });
});

it("writes a change within the hour when it has lasted a second, also when it is told again meanwhile", async () => {
  const written: Notice[] = [];
  const notices = new Notices(
    { limiter: "limits", isNamed: false },
    (notice) => void written.push(notice),
    [],
  );
  const tell = (code: NoticeCode) => notices.tell({ code, state: "store", message: "as it is" });
  tell(NoticeCode.STORE_DOWN);
  tell(NoticeCode.STORE_BACK);
  await pass(10 * MINUTE);
  for (let i = 0; i < 3; i++) {
    tell(NoticeCode.STORE_DOWN);
    await pass(400);
  }
  expect(written.map(({ code }) => code)).toEqual(["STORE_DOWN", "STORE_BACK", "STORE_DOWN"]);
  expect(written.at(-1)?.count).toBe(3);
});

it("writes what has changed once an hour for as long as it stays so, and no more when the app closes", async () => {
  const written: Notice[] = [];
  const notices = new Notices(
    { limiter: "limits", isNamed: false },
    (notice) => void written.push(notice),
    [],
  );
  const tell = (code: NoticeCode) => notices.tell({ code, state: "store", message: "as it is" });
  tell(NoticeCode.STORE_DOWN);
  tell(NoticeCode.STORE_BACK);
  await pass(10 * MINUTE);
  for (let minute = 0; minute < 150; minute++) {
    tell(NoticeCode.STORE_DOWN);
    await pass(MINUTE);
  }
  notices.close();
  expect(written.map(({ code }) => code).slice(2)).toEqual(Array(3).fill("STORE_DOWN"));
});

it("leaves a minute between two lines that say the same, also when the first came late", async () => {
  const written: NoticeCode[] = [];
  const notices = new Notices(
    { limiter: "limits", isNamed: false },
    ({ code }) => void written.push(code),
    [],
  );
  const tell = (code: NoticeCode) => notices.tell({ code, state: "store", message: "as it is" });
  tell(NoticeCode.STORE_DOWN);
  tell(NoticeCode.STORE_BACK);
  await pass(10 * SECOND);
  tell(NoticeCode.STORE_DOWN);
  await pass(51 * SECOND);
  // Written a second ago, though it was told long before.
  expect(written).toEqual(["STORE_DOWN", "STORE_BACK", "STORE_DOWN"]);
  tell(NoticeCode.STORE_BACK);
  await pass(2 * SECOND);
  tell(NoticeCode.STORE_DOWN);
  await pass(56 * SECOND);
  expect(written.slice(3)).toEqual(["STORE_BACK"]);
  await pass(2 * SECOND);
  expect(written.slice(3)).toEqual(["STORE_BACK", "STORE_DOWN"]);
});

describe("the override", () => {
  it("is told as it is now, also when it is switched back and forth within an hour", async () => {
    let answer: Override | undefined;
    const { take, notices } = openLimits({ override: () => answer });
    const change = async (to: Override | undefined) => {
      answer = to;
      await take({ perUser: "ada" });
    };
    const last = () => notices.filter(({ code }) => code === "OVERRIDDEN").at(-1)?.message;
    await change(Override.OFF);
    await change(undefined);
    expect(last()).toContain("as written again");
    await pass(10 * MINUTE);
    await change(Override.OFF);
    await pass(SECOND);
    expect(last()).toContain("nothing is limited");
  });

  it("lets the process end while a line about a change is still to come", () => {
    const { signal, stderr } = runScript(`
      let answer;
      const limits = defineLimits({ perUser: rate(9, { minutes: 1 }) }, { override: () => answer });
      for (answer of [Override.OFF, undefined, Override.OFF]) void (await limits.take({ perUser: "ada" })).ok;`);
    expect(stderr.match(/OVERRIDDEN/g)).toHaveLength(2);
    expect(signal).toBeNull();
  });

  it("lets go of all limits at once and takes them back, and each change is told", async () => {
    let answer: unknown;
    const { take, limits, notices } = openLimits({ override: () => answer as Override });
    const ask = async () => (await take({ perUser: "ada" })).ok;
    expect([await ask(), await ask()]).toEqual([true, false]);
    answer = Override.LOG_ONLY;
    expect([await ask(), await ask()]).toEqual([true, true]);
    answer = Override.OFF;
    expect(await take({ perUser: "bob" })).toEqual({ ok: true, limits: {} });
    expect((await limits.inspect({ perUser: "bob" })).perUser?.left).toBe(1);
    answer = undefined;
    expect(await ask()).toBe(false);
    const switches = notices
      .filter(({ code }) => code === "OVERRIDDEN")
      .map(({ message }) => message);
    expect(switches).toEqual([
      expect.stringContaining("none refuses"),
      expect.stringContaining("nothing is limited"),
      expect.stringContaining("as written again"),
    ]);
  });

  it.each([
    ["answers something else", () => "ALL", "OVERRIDDEN", 'answered "ALL", so nothing is switched'],
    [
      "answers with an object without a text",
      () => Object.create(null),
      "OVERRIDDEN",
      "an object, so nothing is switched",
    ],
    [
      "answers with a promise that rejects",
      async () => {
        throw new Error("no settings");
      },
      "OVERRIDDEN",
      "a promise, so nothing is switched",
    ],
    [
      "throws",
      () => {
        throw new Error("no settings");
      },
      "CALLBACK_FAILED",
      "threw, so nothing is switched: no settings",
    ],
  ])("that %s switches nothing, and is reported", async (_, override, code, message) => {
    const { take, notices } = openLimits({ override: override as () => Override });
    expect([(await take({ perUser: "ada" })).ok, (await take({ perUser: "ada" })).ok]).toEqual([
      true,
      false,
    ]);
    expect(notices).toMatchObject([{ code, message: expect.stringContaining(message) }]);
  });

  it("refuses no bad cost and no missing caller with LOG_ONLY, and lets in who waits", async () => {
    let answer: Override | undefined;
    const limits = defineLimits(
      {
        tokens: rate(5, { minutes: 1 }, { counts: "tokens" }),
        open: concurrency(1, { overLimit: { waitUpTo: { seconds: 5 } } }),
      },
      { override: () => answer, log: () => undefined },
    );
    await limits.hold({ open: "ada" });
    const waiting = Array.from({ length: 5 }, () => follow(limits.hold({ open: "ada" })));
    await pass(10);
    answer = Override.LOG_ONLY;
    for (const tokens of [Number.NaN, 1000])
      expect((await limits.take({ tokens: undefined as never }, { cost: { tokens } })).ok).toBe(
        true,
      );
    // Those requests have read the switch, so nobody has to wait for the next look.
    await pass(0);
    expect(waiting.map(({ answer: held }) => held?.ok)).toEqual(Array(5).fill(true));
  });
});

describe("explain", () => {
  it("says every limit, every default and every route in plain words", () => {
    const limits = defineLimits(
      {
        perUser: rate({ free: 100, paid: 1000 }, { minutes: 1 }),
        steady: rate(6000, { hours: 1 }, { burst: 100, whenStoreDown: StoreDown.ALLOW }),
        tokens: rate(
          20_000,
          { days: 1 },
          { counts: "tokens", burst: Burst.WHOLE_LIMIT, overLimit: OverLimit.LOG_ONLY },
        ),
        open: concurrency(10, {
          overLimit: { waitUpTo: { seconds: 5 }, maxWaiting: { perCaller: 20, total: 1000 } },
          whenStoreDown: StoreDown.REFUSE,
        }),
        signIns: failures(
          () => 5,
          { minutes: 15 },
          { fallback: 3, whenStoreDown: { countInProcess: 2 } },
        ),
        exports: rate(1, { days: 1 }),
        day: quota(1, Every.DAY),
        month: quota({ free: 100, paid: 5000 }, Every.MONTH, {
          timeZone: "Europe/Berlin",
          counts: "cents",
          overLimit: OverLimit.LOG_ONLY,
          whenStoreDown: { countInProcess: 50 },
        }),
        paid: quota(100, Every.YEAR, { begins: (who: { id: string; since: string }) => who.since }),
        guesses: failures(5, { hours: 1 }, { block: { for: { hours: 1 }, upTo: { days: 1 } } }),
        api: rate(9, { minutes: 1 }, { block: { for: { minutes: 10 } } }),
        watched: rate(
          9,
          { minutes: 1 },
          { block: { for: { minutes: 10 } }, overLimit: OverLimit.LOG_ONLY },
        ),
      },
      { store: new BreakableStore(), name: "web" },
    );
    adapterOf(limits).route("GET /orders", ["perUser", "open"], undefined);
    adapterOf(limits).route("POST /chat", ["tokens"], "a function of the request");
    adapterOf(limits).route("GET /health", [], undefined);
    expect(limits.explain()).toMatchInlineSnapshot(`
      "web: 12 limits, counted in Database, a request waits at most 500 ms for it

      perUser   100 (free), 1,000 (paid) requests a minute for each caller, never more in any minute
                Over it: refused (default)
                Store away: each process counts alone, 100 (free), 1,000 (paid) (default)
      steady    6,000 requests an hour for each caller, up to 100 at once. In any hour at most 6,099
                Over it: refused (default)
                Store away: let through
      tokens    LOG ONLY. 20,000 tokens a day for each caller, all of them at once. In any day at most 39,999
                Store away: each process counts alone, 20,000 (default)
      open      10 requests open at once for each caller
                Full: waits up to 5 seconds (20 for each caller, 1,000 in all), then refused
                Store away: refused
      signIns   a function of the caller says how many failures in 15 minutes for each caller, never more in any 15 minutes. 3 when the function gives no number
                Over it: waits up to 2 seconds for attempts that are still undecided, then refused (default)
                Store away: each process counts alone, 2
      exports   1 request a day for each caller, never more in any day
                Over it: refused (default)
                Store away: each process counts alone, 1 (default)
      day       1 request a day for each caller. All of it is there again at midnight (UTC)
                Over it: refused (default)
                Store away: each process counts alone, 1, from what it saw last (default)
      month     LOG ONLY. 100 (free), 5,000 (paid) cents a month for each caller. All of it is there again on the 1st at midnight (Europe/Berlin)
                Store away: each process counts alone, 50
      paid      100 requests a year for each caller. All of it is there again on a day of their own at midnight (UTC)
                Over it: refused (default)
                Store away: each process counts alone, 100, from what it saw last (default)
      guesses   5 failures an hour for each caller, never more in any hour
                Over it: waits up to 2 seconds for attempts that are still undecided, then refused (default)
                Then kept out for 1 hour, each time twice as long, up to 1 day
                Store away: each process counts alone, 5, and whoever is kept out stays out (default)
      api       9 requests a minute for each caller, never more in any minute
                Over it: refused (default)
                Then kept out for 10 minutes
                Store away: each process counts alone, 9, and whoever is kept out stays out (default)
      watched   LOG ONLY. 9 requests a minute for each caller, never more in any minute
                Store away: each process counts alone, 9 (default)

      GET /orders   perUser, open
      POST /chat    tokens. Costs a function of the request
      GET /health   no limit"
    `);
  });
});
