import { expect, it } from "vitest";
import { concurrency } from "../limits/concurrency.js";
import { rate } from "../limits/rate.js";
import { defineLimits } from "./define-limits.js";
import type { LimitsOptions } from "./limits-options.js";

const define = defineLimits as unknown as (limits: object, options?: object) => unknown;
const calls = rate(5, { minutes: 1 });
const from = (callerFrom: string) =>
  concurrency(5, { overLimit: { waitUpTo: { seconds: 5 }, callerFrom } });

it.each([
  ["no limit", () => define({}), "got no limit"],
  [
    "something else than a limit",
    () => define({ calls: { size: 5 } }),
    '"calls" is no limit. Write one with rate(), concurrency(), failures(), quota() or parseRate()',
  ],
  ["nothing as a limit", () => define({ calls: null }), '"calls" is no limit'],
  ["a name with a space", () => define({ "per user": calls }), "can't name a limit"],
  ["a name that begins with a number", () => define({ "2nd": calls }), "can't name a limit"],
  [
    "callers from a limit that doesn't exist",
    () => define({ perUser: calls, perTeam: calls, model: from("perUsr") }),
    'model takes its callers from "perUsr", and there is no limit called "perUsr". Write one of perUser, perTeam',
  ],
  [
    "callers from the limit itself",
    () => define({ perUser: calls, model: from("model") }),
    'model takes its callers from "model", and that is the limit itself. Write one of perUser',
  ],
  [
    "callers from another limit when there is none",
    () => define({ model: from("perUser") }),
    'there is no limit called "perUser". Leave callerFrom out',
  ],
  ["a limiter with a colon in its name", () => define({ calls }, { name: "a:b" }), "every key"],
  ["a limiter without a name", () => define({ calls }, { name: "" }), "every key"],
  ["a limiter with a number for a name", () => define({ calls }, { name: 5n }), "every key"],
  ["a store that is none", () => define({ calls }, { store: {} }), "is no store"],
  ["null for a store", () => define({ calls }, { store: null }), "is no store"],
  [
    "a client of Redis for a store",
    () => define({ calls }, { store: { status: "ready", call: async () => "OK" } }),
    'Pass memory(), or one for several processes, such as redis(client, { app: "shop" }) of @limitwell/store-redis',
  ],
  [
    "an address for a store, without its password",
    () => define({ calls }, { store: "redis://me:p@ss@cache:6379" }),
    '"redis://***@cache:6379"',
  ],
  ["one observer without its list", () => define({ calls }, { observe: {} }), "takes a list"],
  [
    "a function that makes an observer and wasn't called",
    () => define({ calls }, { observe: [{ notice: () => undefined }, () => ({})] }),
    "`observe` got a function, which is no observer: it has none of decision, notice, ended, start. Call it, such as prometheus(registry)",
  ],
  [
    "something that observes nothing",
    () => define({ calls }, { observe: [{ decisions: () => undefined }] }),
    "`observe` got an object, which is no observer: it has none of decision, notice, ended, start",
  ],
  [
    "something that is no function",
    () => define({ calls }, { log: 5 }),
    "`log` is 5. Write a function, such as (notice) =>",
  ],
  ["no observer at all", () => define({ calls }, { observe: [undefined] }), "got undefined"],
  ["an option that isn't there", () => define({ calls }, { strore: {} }), "strore"],
  ["no time for work", () => define({ calls }, { longestWork: { minutes: 0 } }), "longestWork"],
])("throws at the start, and says what is wrong: %s", (_, defineWrongly, says) => {
  expect(defineWrongly).toThrow(
    expect.objectContaining({ name: "LimitError", message: expect.stringContaining(says) }),
  );
});

const everyOption = {
  name: 0,
  store: 0,
  log: 0,
  observe: 0,
  override: 0,
  longestWork: 0,
} satisfies Record<keyof LimitsOptions, unknown>;

it.each(Object.keys(everyOption))("takes no promise as `%s`", (name) => {
  expect(() => define({ calls }, { [name]: Promise.resolve() })).toThrow(/a promise|list/);
});

it("takes no promise instead of its options, which would hold none of them", () => {
  const says = "such as { name: … }, and not as a promise";
  expect(() => define({ calls }, Promise.resolve({ name: "api" }))).toThrow(says);
});

it("takes no option from Object.prototype", () => {
  const polluted = Object.prototype as { name?: string };
  polluted.name = "a:b";
  try {
    expect(() => define({ calls, open: concurrency(1) }, {})).not.toThrow();
  } finally {
    delete polluted.name;
  }
});
