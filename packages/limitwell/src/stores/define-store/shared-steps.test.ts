import { expect, it } from "vitest";
import { type Decide, SharedSteps } from "./shared-steps.ts";

const call = { signal: new AbortController().signal };

interface Step {
  readonly keys: readonly string[];
  /** Reads, decides and saves, and is through. */
  end(): Promise<void>;
  fail(error: unknown): Promise<void>;
}

/** A database that does nothing until the test says so. */
function openDatabase() {
  const saved = new Map<string, string>();
  const steps: Step[] = [];
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const send = (keys: readonly string[], decide: Decide) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    steps.push({
      keys,
      end: () => {
        const values = keys.map((key) => saved.get(key));
        for (const { key, value } of decide(values, Date.now())) saved.set(key, value);
        resolve();
        return settle();
      },
      fail: (error) => {
        reject(error);
        return settle();
      },
    });
    return promise;
  };
  const open = (read: (key: string) => string) => {
    const texts = new Map<string, string>();
    const append = (key: string, name: string) =>
      texts.set(key, `${texts.get(key) ?? read(key)}${name}`);
    const changes = () => Array.from(texts, ([key, value]) => ({ key, value, until: 1 }));
    return { append, changes };
  };
  const shared = new SharedSteps("Books", send, open);
  /** Writes its name behind what stands under each key. */
  const write = (name: string, keys: readonly string[], signal = call.signal) =>
    shared.run({
      keys,
      call: { signal },
      decide: ({ append }) => {
        for (const key of keys) append(key, name);
      },
    });
  return { saved, steps, write };
}

it("sends the first at once, and all that wait for its key together after it", async () => {
  const { saved, steps, write } = openDatabase();
  const all = ["a", "b", "c", "d"].map((name) => write(name, ["one"]));
  expect(steps.map(({ keys }) => keys)).toEqual([["one"]]);
  await steps[0]?.end();
  expect(steps).toHaveLength(2);
  expect(saved.get("one")).toBe("a");
  await steps[1]?.end();
  await Promise.all(all);
  expect(saved.get("one")).toBe("abcd");
});

it("holds up nobody who needs other keys, and lets nobody overtake who needs the same", async () => {
  const { saved, steps, write } = openDatabase();
  void write("a", ["one"]);
  void write("b", ["two", "one"]);
  void write("c", ["two"]);
  void write("d", ["three"]);
  expect(steps.map(({ keys }) => keys)).toEqual([["one"], ["three"]]);
  await steps[1]?.end();
  expect(steps).toHaveLength(2);
  await steps[0]?.end();
  expect(steps[2]?.keys).toEqual(["one", "two"]);
  await steps[2]?.end();
  expect(Object.fromEntries(saved)).toEqual({ one: "ab", two: "bc", three: "d" });
});

it("sends ten steps at once, and up to 50 keys in each that follows", async () => {
  const { steps, write } = openDatabase();
  for (let i = 0; i < 75; i++) void write("a", [`key ${i}`]);
  expect(steps).toHaveLength(10);
  await steps[0]?.end();
  await steps[1]?.end();
  expect(steps.slice(10).map(({ keys }) => keys.length)).toEqual([50, 15]);
});

it("sends a change with more keys than that alone", async () => {
  const { steps, write } = openDatabase();
  void write("a", ["key 0"]);
  void write(
    "b",
    Array.from({ length: 60 }, (_, i) => `key ${i}`),
  );
  void write("c", ["key 0"]);
  await steps[0]?.end();
  expect(steps[1]?.keys).toHaveLength(60);
  await steps[1]?.end();
  expect(steps[2]?.keys).toEqual(["key 0"]);
});

it("doesn't send what was given up while it waited, and holds nobody up for it", async () => {
  const { saved, steps, write } = openDatabase();
  const giveUp = new AbortController();
  void write("a", ["one"]);
  const late = write("b", ["one", "two"], giveUp.signal);
  void write("c", ["two"]);
  giveUp.abort(new Error("Too late"));
  await Promise.all([expect(late).rejects.toThrow("Too late"), steps[0]?.end()]);
  await steps[1]?.end();
  expect(Object.fromEntries(saved)).toEqual({ one: "a", two: "c" });
});

it("fails for all in a step that fails, and goes on with the next", async () => {
  const { saved, steps, write } = openDatabase();
  void write("a", ["one"]);
  const both = [write("b", ["one"]), write("c", ["one"])];
  await steps[0]?.end();
  const next = write("d", ["one"]);
  const failed = both.map((one) => expect(one).rejects.toThrow("The line is cut"));
  await steps[1]?.fail(new Error("The line is cut"));
  await Promise.all(failed);
  await steps[2]?.end();
  await next;
  expect(saved.get("one")).toBe("ad");
});

it("goes on without a step that nobody waits for any more", async () => {
  const { saved, steps, write } = openDatabase();
  const giveUp = new AbortController();
  void write("a", ["one"], giveUp.signal);
  void write("b", ["one"]);
  giveUp.abort();
  expect(steps).toHaveLength(2);
  await steps[1]?.end();
  void write("c", ["one"]);
  void write("d", ["one"]);
  // What arrives late in the end counts too, and lets nobody go sooner.
  await steps[0]?.end();
  expect(steps).toHaveLength(3);
  await steps[2]?.end();
  await steps[3]?.end();
  expect(saved.get("one")).toBe("bacd");
});
