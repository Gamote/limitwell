import { describe, expect, it } from "vitest";
import { concurrency, defineLimits } from "../src/index.ts";
import { type DefineStoreOptions, defineStore } from "../src/store.ts";
import { type OpenStores, storeSuite } from "../src/store-suite.ts";
import { type Mistakes, Table, type TableOptions } from "./table.ts";

interface Database extends TableOptions {
  /** What is wrong in the `change` of each process. */
  readonly mistakes?: (index: number) => Mistakes;
}

function openOn({ mistakes, ...options }: Database): OpenStores {
  return (processes) => {
    const table = new Table(options);
    const stores = Array.from({ length: processes }, (_, i) =>
      defineStore({ name: "Table", change: table.connect(mistakes?.(i)) }),
    );
    return { stores, moveClock: table.moveClock };
  };
}

describe.each([
  { what: "deletes what is over", keepsWhatIsOver: false },
  { what: "still has what is over", keepsWhatIsOver: true },
])("a store of defineStore() on a database that $what", ({ keepsWhatIsOver }) => {
  for (const { name, run } of storeSuite)
    it(name, (test) => run(openOn({ keepsWhatIsOver }), test));
});

describe("the tests for stores notice a `change` that", () => {
  const rush = "of 1,000 requests at the same moment, exactly as many pass as fit";
  const lostPlace = "a place that nobody renews ends after its time, and not before";
  const block = "a reset ends a block in every process, and forgets those before it";

  it.each<[string, (index: number) => Mistakes, string, string]>([
    ["locks no key without a text", () => ({ locksNoMissingKey: true }), rush, "expected 5, got"],
    ["locks nothing", () => ({ locksNothing: true }), rush, "expected 5, got"],
    ["saves nothing", () => ({ savesNothing: true }), block, "3 requests in a row were let in"],
    [
      "takes the time from its own server",
      (index) => ({ clockAheadMs: index * 1000 }),
      lostPlace,
      "had ended after",
    ],
  ])("%s", async (_, mistakes, rule, message) => {
    const test = storeSuite.find(({ name }) => name === rule);
    await expect(test?.run(openOn({ mistakes }), { skip: expect.unreachable })).rejects.toThrow(
      message,
    );
  });
});

describe("defineStore()", () => {
  const change = () => {};

  it.each([
    [
      { change },
      'The `name` of defineStore() is undefined. Write what people call the store, such as "Postgres"',
    ],
    [{ name: "", change }, 'The `name` of defineStore() is "". Write'],
    [{ name: "Books" }, "`change` is undefined. Write a function, such as (keys, decide) => …"],
    [{ name: "Books", change, deadline: 500 }, "The `deadline` is 500. Write it with its unit"],
    [{ name: "Books", change, deadlineMs: 500 }, 'defineStore() has no option "deadlineMs"'],
    [{ name: "Books", change, keptIn: "shelf" }, '`keptIn` is "shelf". Write a function'],
    [{ name: "Books", change, findNotices: [] }, "`findNotices` is a list. Write a function"],
    [{ name: "Books", change, onNotice: {} }, "`onNotice` is an object. Write a function"],
  ])("has an app told what is wrong with %o", (options, message) => {
    const open = () => defineStore(options as unknown as DefineStoreOptions);
    expect(() => defineLimits({ work: concurrency(1) }, { store: open() })).toThrow(message);
  });
});
