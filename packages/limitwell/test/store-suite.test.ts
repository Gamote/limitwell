import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memory, type Store } from "../src/index.ts";
import {
  type OpenedStores,
  type OpenStores,
  storeSuite,
  type TestContext,
} from "../src/store-suite.ts";

let ahead = 0;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  ahead = 0;
  const { now } = Date;
  vi.spyOn(Date, "now").mockImplementation(() => now() + ahead);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const moveClock = (ms: number) => {
  ahead += ms;
};

/** `memory()` never hears of an end twice, so it doesn't know one again. Whoever builds on it has to. */
function buildOn(inner: Store, knowsAgain: boolean): Store {
  const finished = new Map<string, Promise<readonly string[]>>();
  let calls = 0;
  /** What came before looks new when each call gets another number. */
  const asCounted = <Call extends { readonly number: number }>(call: Call): Call =>
    knowsAgain ? call : { ...call, number: ++calls };
  return {
    name: "File",
    check: (check, call) => inner.check(check, call),
    finish: (finish, call) => {
      const name = `${finish.process} ${finish.number}`;
      const marks = (knowsAgain && finished.get(name)) || inner.finish(finish, call);
      finished.set(name, marks);
      return marks;
    },
    renew: (renew, call) => inner.renew(renew, call),
    pause: (pause, call) => inner.pause(asCounted(pause), call),
    inspect: (limits, call) => inner.inspect(limits, call),
    reset: (reset, call) => inner.reset(asCounted(reset), call),
  };
}

describe("memory()", () => {
  const openStores: OpenStores = () => ({ stores: [memory()], shared: false, moveClock });

  // Nothing is too slow here, so a test that says so has a mistake, and looks at nothing.
  const skipButSlow = (context: TestContext): TestContext => ({
    skip: (reason) => {
      expect(reason).not.toContain("too slow");
      context.skip(reason);
    },
  });

  for (const { name, run } of storeSuite) it(name, (test) => run(openStores, skipButSlow(test)));
});

describe("a store that is slow", () => {
  const [test] = storeSuite.filter(({ name }) => name.startsWith("a block ends when it was told"));

  /** Every call takes five seconds the first so many times that a test begins. */
  function openSlowStores(times: number) {
    let late = 0;
    const { now } = performance;
    vi.spyOn(performance, "now").mockImplementation(() => now.call(performance) + late);
    const open = vi.fn<OpenStores>(() => {
      const store = memory();
      const check = store.check.bind(store);
      const isSlow = open.mock.calls.length <= times;
      store.check = (...asked) => {
        if (isSlow) late += 5000;
        return check(...asked);
      };
      return { stores: [store], shared: false, moveClock };
    });
    return open;
  }

  it("is looked at again by a test that found everything over", async () => {
    const open = openSlowStores(4);
    const skip = vi.fn();
    await test?.run(open, { skip });
    expect(open).toHaveBeenCalledTimes(5);
    expect(skip).not.toHaveBeenCalled();
  });

  it("is said to be too slow when that happens each time, and no rule counts as broken", async () => {
    const open = openSlowStores(100);
    const skip = vi.fn();
    await test?.run(open, { skip });
    expect(open).toHaveBeenCalledTimes(5);
    expect(skip.mock.calls).toEqual([
      [expect.stringMatching(/too slow, 5 times in a row: .* 2000 ms$/)],
    ]);
  });
});

describe("a right store that is far away", () => {
  const CALLS = ["check", "finish", "renew", "pause", "inspect", "reset"] as const;

  /** Every call takes so long, half of it before the store decides. The clocks are moved, so nobody waits. */
  function storesAtADistanceOf(callMs: number): OpenStores {
    let late = 0;
    const { now } = performance;
    vi.spyOn(performance, "now").mockImplementation(() => now.call(performance) + late);
    const travel = () => {
      late += callMs / 2;
      moveClock(callMs / 2);
    };
    return () => {
      const store = memory();
      for (const name of CALLS) {
        const call = store[name].bind(store) as (...asked: unknown[]) => Promise<unknown>;
        const askFromFarAway = async (...asked: unknown[]) => {
          travel();
          const answer = await call(...asked);
          travel();
          return answer;
        };
        Object.assign(store, { [name]: askFromFarAway });
      }
      return { stores: [store], shared: false, moveClock };
    };
  }

  it.each([5, 25, 100, 400])("is never blamed: %i ms for each call", async (callMs) => {
    const open = storesAtADistanceOf(callMs);
    const blamed: string[] = [];
    for (const { name, run } of storeSuite)
      await run(open, { skip: () => {} }).catch((error) => blamed.push(`${name}: ${error}`));
    expect(blamed).toEqual([]);
  });
});

describe("a computer that corrects its clock while a test runs", () => {
  const [test] = storeSuite.filter(({ name }) => name.startsWith("a block ends when it was told"));

  /** The first so many times that a test begins, the clock of the day goes ahead by 20 ms at the first look. */
  function openCorrectedStores(times: number) {
    const open = vi.fn<OpenStores>(() => {
      const store = memory();
      const inspect = store.inspect.bind(store);
      let correction = open.mock.calls.length <= times ? 20 : 0;
      store.inspect = (...asked) => {
        ahead += correction;
        correction = 0;
        return inspect(...asked);
      };
      return { stores: [store], shared: false, moveClock };
    });
    return open;
  }

  it("has a test that fails begin anew", async () => {
    const open = openCorrectedStores(4);
    await test?.run(open, { skip: expect.unreachable });
    expect(open).toHaveBeenCalledTimes(5);
  });

  it("has a test that fails without that not begin anew", async () => {
    const close = vi.fn();
    const open = vi.fn<OpenStores>(() => {
      return { stores: [memory()], shared: false, moveClock: () => {}, close };
    });
    await expect(test?.run(open, { skip: expect.unreachable })).rejects.toThrow("`waitMs`");
    expect(open).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("hides no broken rule, however often that happens", async () => {
    const open = openCorrectedStores(100);
    await expect(test?.run(open, { skip: expect.unreachable })).rejects.toThrow("`waitMs`");
    expect(open).toHaveBeenCalledTimes(5);
  });
});

const findTests = (names: RegExp) => storeSuite.filter(({ name }) => names.test(name));

describe("a store whose calls take long", () => {
  const never = () => new Promise<never>(() => {});

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** What the test says, after so much time at most. */
  async function runFor(ms: number, names: RegExp, open: OpenStores): Promise<string> {
    const [test] = findTests(names);
    let said = "";
    void test?.run(open).then(
      () => (said = "passed"),
      (error) => (said = String(error)),
    );
    for (let passed = 0; passed < ms && said === ""; passed += 1000)
      await vi.advanceTimersByTimeAsync(1000);
    return said;
  }

  it.each([
    { call: "check", names: /^after each request exactly/ },
    { call: "check", names: /^a request that nobody waits for/ },
    { call: "finish", names: /^work that ends twice/ },
    { call: "renew", names: /^a renewed place lives on/ },
    { call: "pause", names: /^a pause holds for every process/ },
    { call: "inspect", names: /^after each request exactly/ },
    { call: "reset", names: /^a reset forgets one caller/ },
    { call: "findNotices", names: /^what an app should know/ },
  ])("is told which call never ends: $call, in $names", async ({ call, names }) => {
    const store = { ...buildOn(memory(), true), [call]: never } as Store;
    const said = await runFor(21_000, names, () => ({ stores: [store, store, store] }));
    expect(said).toContain(`\`${call}\` never ended`);
  });

  it("is told that `close` never ends", async () => {
    const open = () => ({ stores: [memory()], shared: false, close: never });
    const said = await runFor(21_000, /^after each request exactly/, open);
    expect(said).toContain("`close` never ended");
  });

  it("may take minutes to start its database", async () => {
    const open = async () => {
      await sleep(300_000);
      return { stores: [memory()], shared: false };
    };
    const said = await runFor(400_000, /^of 1,000 requests at the same moment/, open);
    expect(said).toBe("passed");
  });

  it("is told about the call when closing waits for that call", async () => {
    const store = { ...buildOn(memory(), true), check: never } as Store;
    const open = () => ({ stores: [store], shared: false, close: never });
    const said = await runFor(21_000, /^after each request exactly/, open);
    expect(said).toContain("`check` never ended");
  });

  it("passes when it answers one after the other, so that the last of 1,000 waits for long", async () => {
    const store = memory();
    const check = store.check.bind(store);
    let last: Promise<unknown> = Promise.resolve();
    store.check = (...asked) => {
      const answer = last.then(() => sleep(50)).then(() => check(...asked));
      last = answer;
      return answer;
    };
    const open = () => ({ stores: [store], shared: false });
    const said = await runFor(600_000, /^of 1,000 requests at the same moment/, open);
    expect(said).toBe("passed");
    // A timer that is left would keep the tests of an app from ending.
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a store for one process that somebody has built on memory()", () => {
  it.each(findTests(/^(a correction|the end).* arrives/))(
    "is tested for this too: $name",
    async ({ run }) => {
      const skip = vi.fn();
      await run(() => ({ stores: [buildOn(memory(), true)], shared: false, moveClock }), { skip });
      expect(skip).not.toHaveBeenCalled();
    },
  );
});

it("a store counts as shared unless its author says otherwise, and then one isn't enough", async () => {
  const [test] = findTests(/^a check that arrives twice/);
  const run = (opened: Partial<OpenedStores>) =>
    test?.run(() => ({ stores: [memory()], moveClock, ...opened }), { skip });
  const skip = vi.fn();
  await expect(run({})).rejects.toThrow("write `shared: false` beside `stores`");
  expect(skip).not.toHaveBeenCalled();
  await run({ shared: false });
  expect(skip.mock.calls).toEqual([[expect.stringContaining("openStores says `shared: false`")]]);
});

describe("a store that knows no call again", () => {
  const openStores: OpenStores = () => {
    const store = buildOn(memory(), false);
    return { stores: [store, store, store], moveClock };
  };
  // A check that was refused is decided anew by every store, and no place of memory() ends twice.
  const tests = findTests(/ arrived? |arrives (twice|again)/).filter(
    ({ name }) => !/refused|^the end/.test(name),
  );

  it.each(tests)("is told what to do: $name", async ({ run }) => {
    const message = /So keep `process` and `number` of each call for `REMEMBER_CALLS_MS`/;
    await expect(run(openStores)).rejects.toThrow(message);
  });
});

describe("a shared store whose places never end by themselves", () => {
  const openStores: OpenStores = () => {
    const store = buildOn(memory(), true);
    return { stores: [store, store, store], moveClock };
  };
  const tests = findTests(
    /nobody renews (still )?ends|renewed place|at their own time|whose end nobody told/,
  );

  it.each(tests)("is told so: $name", async ({ run }) => {
    await expect(run(openStores)).rejects.toThrow(/ still there | got |nobody gets in/);
  });
});

describe("a store that says what an app should know", () => {
  const [test] = findTests(/^what an app should know/);
  const runWith = async (findNotices: () => Promise<unknown>) => {
    const store = { ...buildOn(memory(), true), findNotices } as Store;
    await test?.run(() => ({ stores: [store], shared: false, moveClock }));
  };

  it("may say nothing or several things", async () => {
    for (const notices of [[], ["one", "another"]]) await runWith(async () => notices);
  });

  it.each([
    { how: "as one text", find: async () => "it lost its counts", message: "a list of sentences" },
    { how: "never", find: async () => Promise.reject(new Error("denied")), message: "denied" },
  ])("is told when it says that $how", async ({ find, message }) => {
    await expect(runWith(find)).rejects.toThrow(message);
  });
});
