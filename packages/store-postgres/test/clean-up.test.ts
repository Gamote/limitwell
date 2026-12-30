import { setTimeout as sleep } from "node:timers/promises";
import { defineLimits, type Notice, rate } from "limitwell";
import { Client, Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { postgres } from "../src/index.ts";
import { newApp } from "./open-stores.ts";
import { type PostgresServer, startServer } from "./servers.ts";

let server: PostgresServer;
let pool: Pool;
beforeAll(async () => {
  server = await startServer();
  pool = new Pool(server.address);
}, 60_000);
afterAll(async () => {
  await pool?.end();
  await server?.close();
});

/** A server of an app that has just started, which asks so many times, one after the other. */
function openProcess(onNotice = (_notice: Notice) => {}) {
  const limits = defineLimits(
    { perUser: rate(100, { hours: 1 }) },
    { store: postgres(pool, { app: newApp() }), log: onNotice },
  );
  return async (times: number) => {
    for (let i = 0; i < times; i++) void (await limits.take({ perUser: "ada" })).ok;
  };
}

const count = async (where: string) => {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM limitwell.counts ${where}`);
  return rows[0].n;
};

const NOW = "(extract(epoch FROM now()) * 1000)::bigint";
const addOver = (rows: number) =>
  pool.query(`INSERT INTO limitwell.counts
    SELECT 'over' || i, 'x', ${NOW} - i FROM generate_series(1, ${rows}) i`);
/** Nobody waits for the clean-up. It is through when every connection rests. */
const countOver = async () => {
  // Not with `vi.waitUntil`, which would move the clock of a test on.
  while (pool.waitingCount > 0 || pool.idleCount < pool.totalCount) await sleep(1);
  return count("WHERE key LIKE 'over%'");
};

beforeEach(async () => {
  await openProcess()(1);
  await pool.query("TRUNCATE limitwell.counts");
});
afterEach(() => void vi.useRealTimers());

it("deletes what is over, a thousand at a time until nothing is left, and nothing else", async () => {
  const ask = openProcess();
  await addOver(2500);
  await pool.query(`INSERT INTO limitwell.counts
    SELECT 'left' || i, 'x', ${NOW} + 60000 FROM generate_series(1, 20) i`);
  for (const left of [1500, 500, 0]) {
    await ask(1);
    expect(await countOver()).toBe(left);
  }
  expect(await count("WHERE key LIKE 'left%'")).toBe(20);
});

it("looks for it every ten seconds, and not with every request", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const ask = openProcess();
  await ask(1);
  expect(await countOver()).toBe(0);
  await addOver(5);
  vi.advanceTimersByTime(9999);
  await ask(3);
  expect(await countOver()).toBe(5);
  vi.advanceTimersByTime(1);
  await ask(1);
  expect(await countOver()).toBe(0);
});

it("holds up no request, and takes no answer away, however long it lasts", async () => {
  await addOver(1);
  await pool.query(`CREATE FUNCTION wait_long() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN PERFORM pg_sleep(5); RETURN OLD; END $$;
    CREATE TRIGGER slow BEFORE DELETE ON limitwell.counts EXECUTE FUNCTION wait_long()`);
  const notices: Notice[] = [];
  try {
    const from = performance.now();
    await openProcess((notice) => notices.push(notice))(3);
    expect(performance.now() - from).toBeLessThan(400);
    expect(notices).toEqual([]);
  } finally {
    // It waits until Postgres has ended the clean-up.
    await pool.query("DROP FUNCTION wait_long CASCADE");
  }
});

it("doesn't wait for a row that somebody else holds at this moment", async () => {
  await addOver(2);
  const other = new Client(server.address);
  await other.connect();
  try {
    await other.query("BEGIN; SELECT FROM limitwell.counts WHERE key = 'over1' FOR UPDATE");
    await openProcess()(1);
    expect(await countOver()).toBe(1);
  } finally {
    await other.end();
  }
});
