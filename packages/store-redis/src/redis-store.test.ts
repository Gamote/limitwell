import { inspect as print } from "node:util";
import { NoConnection, type StoreCheck } from "limitwell/store";
import { describe, expect, it } from "vitest";
import { exactRate } from "../../limitwell/src/stores/suite/limits.ts";
import { createAbortController } from "./platform.ts";
import { redis } from "./redis.ts";

const LOST = /without its counts/;
const DROPS = /drops keys/;
const check: StoreCheck = {
  process: "p",
  number: 1,
  limits: [exactRate(5, 1000)],
  placeLastsMs: 1000,
};
const call = () => ({ signal: createAbortController().signal });

/** What a command is about: some scripts are only there to give it a key. */
function readAsked([name = "", script = ""]: readonly string[]): string {
  return /^\s*(?:return )?redis\.call\('(\w+)'/.exec(script)?.[1] ?? name;
}

/** As much of a Redis as the notices need: it lets everybody in, and holds the text that is gone when all is lost. */
function openRedis() {
  let text: unknown;
  const failing = new Map<string, unknown>();
  const sent: string[][] = [];
  const store = redis(
    async (command) => {
      const asked = readAsked(command);
      sent.push(command);
      const error = failing.get(asked);
      if (error !== undefined) throw error;
      if (asked === "INFO") return "maxmemory:100\r\nmaxmemory_policy:allkeys-lru\r\n";
      if (asked !== "SET") return [1, 1, 1, 4, "0", "1000", "mark", ""];
      text ??= command[4];
      return text;
    },
    { app: "shop" },
  );
  const told: string[] = [];
  store.onNotice?.((message) => void told.push(message));
  const find = async () => store.findNotices?.();
  const loseEverything = () => {
    text = undefined;
  };
  return { store, told, find, loseEverything, failing, sent };
}

describe("what an app should know about its Redis", () => {
  it("is that keys are dropped, and once that all counts are lost", async () => {
    const { find, loseEverything } = openRedis();
    const drops = expect.stringMatching(DROPS);
    expect(await find()).toEqual([drops]);
    expect(await find()).toEqual([drops]);
    loseEverything();
    expect(await find()).toEqual([drops, expect.stringMatching(LOST)]);
    expect(await find()).toEqual([drops]);
  });

  it.each(["SET", "INFO"])(
    "can't be said when the connection breaks during %s, and nothing is lost by that",
    async (name) => {
      const { find, loseEverything, failing } = openRedis();
      await find();
      loseEverything();
      failing.set(name, new NoConnection("gone"));
      await expect(find()).rejects.toThrow(NoConnection);
      failing.clear();
      expect(await find()).toContainEqual(expect.stringMatching(LOST));
    },
  );

  it.each(["SET", "INFO"])("isn't said when Redis refuses %s", async (name) => {
    const { find, failing } = openRedis();
    await find();
    failing.set(
      name,
      new Error(`NOPERM this user has no permissions to run the '${name}' command`),
    );
    expect(await find()).toEqual(name === "INFO" ? [] : [expect.stringMatching(DROPS)]);
  });

  it("is told by itself when Redis has forgotten a script, after one look for however many requests", async () => {
    const { store, told, find, loseEverything, failing, sent } = openRedis();
    const askTogether = () =>
      Promise.all(Array.from({ length: 5 }, () => store.check(check, call())));
    await askTogether();
    expect(sent.filter(([, script]) => script?.includes("sha1hex"))).toHaveLength(1);
    await find();
    failing.set("evalsha", new Error("NOSCRIPT No matching script"));
    for (const times of [1, 2]) {
      loseEverything();
      sent.length = 0;
      await askTogether();
      expect(sent.filter(([name]) => name === "evalsha")).toHaveLength(5);
      expect(sent.filter((command) => readAsked(command) === "SET")).toHaveLength(1);
      await expect.poll(() => told).toEqual(Array(times).fill(expect.stringMatching(LOST)));
    }
  });
});

it("sends nothing but scripts with a key of the app, since a cluster client finds the server by it", async () => {
  const { store, find, sent } = openRedis();
  const { limits } = check;
  await store.check(check, call());
  await store.inspect(limits, call());
  await store.reset({ process: "p", number: 2, limits }, call());
  await find();
  expect(sent.length).toBeGreaterThan(5);
  for (const [name, , keyCount, key] of sent) {
    expect(name).toMatch(/^eval(sha)?$/);
    expect(Number(keyCount)).toBeGreaterThan(0);
    expect(key).toMatch(/^\{shop\}:/);
  }
});

describe("a check", () => {
  it("sends a check once when it fails, since Redis may have counted it all the same", async () => {
    const { store, failing, sent } = openRedis();
    await store.check(check, call());
    // Its name comes beside the answer.
    await store.inspect(check.limits, call());
    sent.length = 0;
    failing.set("evalsha", new Error("Connection is closed."));
    await expect(store.check(check, call())).rejects.toThrow("Connection is closed.");
    expect(sent.map(([name]) => name)).toEqual(["evalsha"]);
  });
});

it("shows nothing of its client to whoever logs the store, since that has the password", () => {
  const client = Object.assign(async () => "OK", { options: { password: "hunter2" } });
  const store = redis(client, { app: "shop" });
  expect(store.keptIn?.()).toEqual({ client, name: "shop" });
  expect(print(store, { depth: 9, showHidden: true, getters: true })).not.toContain("hunter2");
});
