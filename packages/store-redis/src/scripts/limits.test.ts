import { LimitKind } from "limitwell";
import type { StoreLimit } from "limitwell/store";
import { expect, it } from "vitest";
import { limitArguments } from "./limits.js";
import { turnArguments } from "./next-server.js";

const limit = {
  kind: LimitKind.RATE,
  limiter: "api",
  name: "calls",
  key: "api:calls:ada",
  units: 1,
  size: 5,
  microsecondsPerUnit: 200_000,
  countsForMs: 1000,
  groupMs: 10,
  block: { firstMs: 1000, mostMs: 8000 },
  tellFrees: false,
  enforced: true,
} satisfies StoreLimit;

/**
 * Another value for every field of a limit, so a new field doesn't compile before somebody has thought of it here. They
 * are close to the ones above, since a count stored in another form would hide that a number isn't sent.
 */
const others: Required<StoreLimit> = {
  kind: LimitKind.FAILURES,
  limiter: "jobs",
  name: "mails",
  key: "api:calls:bob",
  units: 2,
  size: 6,
  microsecondsPerUnit: 100_000,
  countsForMs: 2000,
  groupMs: 20,
  periods: [0, 1, 2, 3],
  block: { firstMs: 1000, mostMs: 9000 },
  waitedMs: 1500,
  tellFrees: true,
  enforced: false,
};

it("sends every field of a limit to the scripts, but for those that stand in its keys", () => {
  const sent = (one: StoreLimit) => [...limitArguments(one), turnArguments([one], "")].join();
  const names = Object.keys(others) as (keyof StoreLimit)[];
  const unsent = names.filter((name) => sent({ ...limit, [name]: others[name] }) === sent(limit));
  expect(unsent).toEqual(["limiter", "name", "key"]);
});
