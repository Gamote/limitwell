import { defineLimits, NoConnection, type Notice, rate } from "limitwell";
import { Client, Pool } from "pg";
import postgresJs from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { postgres } from "../src/index.ts";
import { type ClientKind, clientKinds, type OpenClient } from "./clients.ts";
import { Break, type Network, openNetwork } from "./network.ts";
import { newApp, withStatements } from "./open-stores.ts";
import { type PostgresServer, startServer } from "./servers.ts";

const LIMIT = 10;
/** What `postgres()` has when nobody sets one, and a while for a computer with much to do. */
const DEADLINE_MS = 500;
const WHILE_MS = 400;

let server: PostgresServer;
let network: Network;
beforeAll(async () => {
  server = await startServer();
}, 60_000);
beforeEach(async () => {
  network = await openNetwork(server.address);
});
afterEach(() => network.close());
afterAll(() => server?.close());

/** One server of an app. */
function openProcess({ client }: OpenClient, app: string) {
  const notices: Notice[] = [];
  const limits = defineLimits(
    { perUser: rate(LIMIT, { hours: 1 }) },
    { store: postgres(client, { app }), log: (notice) => void notices.push(notice) },
  );
  const ask = async (user = "ada") => {
    const from = performance.now();
    const { ok } = await limits.take({ perUser: user });
    return { ok, tookMs: performance.now() - from };
  };
  /** Rejected while this process counts alone. */
  const left = async () => (await limits.inspect({ perUser: "ada" })).perUser?.left;
  const untilBack = (timeout = 10_000) =>
    vi.waitUntil(
      () =>
        left().then(
          () => true,
          () => false,
        ),
      { timeout, interval: 20 },
    );
  return { ask, left, untilBack, codes: () => notices.map(({ code }) => code), notices };
}

async function withProcess(
  { open }: ClientKind,
  test: (process: ReturnType<typeof openProcess>, app: string) => Promise<void>,
): Promise<void> {
  const opened = open(network.address);
  const app = newApp();
  try {
    await test(openProcess(opened, app), app);
  } finally {
    // Or a client may wait for an answer that never comes.
    await network.close();
    await opened.close();
  }
}

describe.each(clientKinds)("with $name", (kind) => {
  it.each([
    { what: "before a step", text: "pg_advisory_xact_lock", how: Break.BEFORE, counts: 0 },
    { what: "after the lock", text: "pg_advisory_xact_lock", how: Break.AFTER, counts: 0 },
    { what: "before the counts are saved", text: "INSERT", how: Break.BEFORE, counts: 0 },
    { what: "after they are saved", text: "INSERT", how: Break.AFTER, counts: 1 },
  ])(
    "a connection breaks $what: the request passes, and the next ones count together again",
    async ({ text, how, counts }) => {
      await withProcess(kind, async ({ ask, left, untilBack, codes }) => {
        await ask();
        network.breakAt(text, how);
        const { ok, tookMs } = await ask();
        expect(ok).toBe(true);
        expect(tookMs).toBeLessThan(WHILE_MS);
        await untilBack();
        expect(await left()).toBe(LIMIT - 1 - counts);
        expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
      });
    },
  );

  it("no connection at all: nobody waits, each server counts alone, and then all count together", async () => {
    await withProcess(kind, async ({ ask, left, untilBack, codes }) => {
      for (let i = 0; i < 3; i++) await ask();
      await network.close();
      const asked = [];
      for (let i = 0; i < LIMIT + 1; i++) asked.push(await ask("bob"));
      expect(asked.filter(({ ok }) => ok)).toHaveLength(LIMIT);
      expect(Math.max(...asked.map(({ tookMs }) => tookMs))).toBeLessThan(WHILE_MS);
      await network.open();
      await untilBack();
      expect(await left()).toBe(LIMIT - 3);
      expect(codes()).toEqual(["STORE_DOWN", "STORE_BACK"]);
    });
  });

  it("an app that starts before Postgres does", async () => {
    await network.close();
    await withProcess(kind, async ({ ask, left, untilBack }) => {
      expect((await ask()).ok).toBe(true);
      await network.open();
      await untilBack();
      await ask();
      expect(await left()).toBe(LIMIT - 1);
    });
  });

  it("a server that vanishes and leaves its connections open: requests wait for the deadline, and the counts go on", async () => {
    await withProcess(kind, async ({ ask, left, untilBack }) => {
      await ask();
      network.vanish();
      const { ok, tookMs } = await ask();
      expect(ok).toBe(true);
      expect(tookMs).toBeLessThan(DEADLINE_MS + WHILE_MS);
      await untilBack(20_000);
      expect(await left()).toBeGreaterThanOrEqual(LIMIT - 2);
    });
  });

  it("another server of the app vanishes with a lock: it is free again after the deadline", async () => {
    const app = newApp();
    const [gone, other] = [kind.open(network.address), kind.open(server.address)];
    try {
      const [first, second] = [openProcess(gone, app), openProcess(other, app)];
      await first.ask();
      await second.ask();
      network.breakAt("INSERT", Break.SILENT);
      const asked = first.ask();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const { ok, tookMs } = await second.ask();
      expect(ok).toBe(true);
      expect(tookMs).toBeGreaterThan(100);
      expect((await asked).ok).toBe(true);
      await second.untilBack();
      expect((await second.ask()).tookMs).toBeLessThan(WHILE_MS);
    } finally {
      await network.close();
      await Promise.all([gone.close(), other.close()]);
    }
  });

  it("sends nothing for a caller who gave up before there was a connection, and gives that back", async () => {
    const { client, close } = kind.open(server.address, 1);
    const store = postgres(client, { app: newApp() });
    const reset = { process: "one", number: 1, limits: [] };
    try {
      const late = store.reset(reset, { signal: AbortSignal.abort("late") });
      await expect(late).rejects.toBe("late");
      await store.reset(reset, { signal: AbortSignal.timeout(DEADLINE_MS) });
    } finally {
      await close();
    }
  });

  it("tells a lost connection from an error of Postgres", async () => {
    const { client, close } = kind.open(network.address);
    const store = postgres(client, { app: newApp() });
    const reset = { process: "one", number: 1, limits: [] };
    const ask = () => store.reset(reset, { signal: AbortSignal.timeout(DEADLINE_MS) });
    const other = new Client(server.address);
    await other.connect();
    try {
      await ask();
      await other.query("BEGIN; LOCK TABLE limitwell.counts");
      await expect(ask()).rejects.toMatchObject({ code: "57014" });
      const ended = expect(ask()).rejects.toThrow(NoConnection);
      await vi.waitUntil(async () => {
        const { rowCount } = await other.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE wait_event = 'relation' AND datname = current_database()",
        );
        return rowCount === 1;
      });
      await ended;
      await network.close();
      await expect(ask()).rejects.toThrow(NoConnection);
    } finally {
      await other.end();
      await close();
    }
  });

  it("a connection that says nothing more is ended, or it would keep its place in the pool", async () => {
    const opened = kind.open(network.address, 1);
    try {
      const { ask, untilBack } = openProcess(opened, newApp());
      await ask();
      network.vanish();
      await ask();
      await untilBack(20_000);
    } finally {
      await network.close();
      await opened.close();
    }
  });

  it("another server has taken over: a connection to the old one, which only reads now, is ended", async () => {
    const { client, close } = kind.open(server.address, 1);
    let old = 0;
    const store = withStatements(client, (sql) =>
      sql.replace(
        /^BEGIN/,
        () =>
          `DO $$ BEGIN IF pg_backend_pid() = ${old} THEN RAISE feature_not_supported; END IF; END $$; BEGIN`,
      ),
    );
    const other = new Client(server.address);
    await other.connect();
    const findConnections = async () => {
      const { rows } = await other.query(
        "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
      );
      return rows.map(({ pid }) => pid);
    };
    try {
      const { ask, left, untilBack, notices } = openProcess({ client: store, close }, newApp());
      await ask();
      [old] = await findConnections();
      expect((await ask()).ok).toBe(true);
      expect(notices[0]?.error).toBeInstanceOf(NoConnection);
      await untilBack(2000);
      expect(await left()).toBe(LIMIT - 1);
      expect(await findConnections()).not.toContain(old);
    } finally {
      await other.end();
      await close();
    }
  });
});

it.each(clientKinds)(
  "an app that stands still in the middle of a step, for less long than Postgres waits, is counted: $name",
  async (kind) => {
    const { client, close } = kind.open(server.address, 1);
    let isStill = false;
    const store = withStatements(client, (sql) => {
      if (isStill && sql.startsWith("INSERT"))
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, DEADLINE_MS + 200);
      return sql;
    });
    try {
      const { ask, left, codes } = openProcess({ client: store, close }, newApp());
      await ask();
      isStill = true;
      await ask();
      isStill = false;
      expect(await left()).toBe(LIMIT - 2);
      expect(codes()).toEqual([]);
    } finally {
      await close();
    }
  },
);

describe("another server of the app is in the middle of a step with the same count", () => {
  /** Until `go`, which answers when that was by the clock of Postgres. */
  async function hold(app: string) {
    const holder = new Client(server.address);
    await holder.connect();
    const { rowCount } = await holder.query(
      "SELECT pg_advisory_lock(hashtextextended(key, 0)) FROM limitwell.counts WHERE key LIKE $1",
      [`${app}:%`],
    );
    expect(rowCount).toBe(1);
    const go = async () => {
      const { rows } = await holder.query(
        "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float AS at, pg_advisory_unlock_all()",
      );
      return rows[0].at;
    };
    return { go, end: () => holder.end() };
  }

  it("a step that waited for it counts at the time after that", async () => {
    const pool = new Pool(server.address);
    const app = newApp();
    const { ask } = openProcess({ client: pool, close: () => pool.end() }, app);
    await ask();
    const { go, end } = await hold(app);
    try {
      const asked = ask();
      await new Promise((resolve) => setTimeout(resolve, 200));
      const wentAt = await go();
      await asked;
      const { rows } = await pool.query(
        "SELECT (value::json->>'t')::float AS at FROM limitwell.counts WHERE key LIKE $1",
        [`${app}:%`],
      );
      expect(rows[0].at).toBeGreaterThanOrEqual(wentAt);
    } finally {
      await end();
      await pool.end();
    }
  });

  it("a step that waits too long ends in Postgres, and its connection stays", async () => {
    const pool = new Pool({ ...server.address, max: 1 });
    const app = newApp();
    const { ask, left, untilBack } = openProcess({ client: pool, close: () => pool.end() }, app);
    await ask();
    const { go, end } = await hold(app);
    try {
      const { ok, tookMs } = await ask();
      expect(ok).toBe(true);
      expect(tookMs).toBeGreaterThan(DEADLINE_MS - 50);
      await vi.waitUntil(() => pool.idleCount === pool.totalCount);
      expect(pool.totalCount).toBe(1);
      await go();
      await untilBack();
      expect(await left()).toBe(LIMIT - 1);
    } finally {
      await end();
      await pool.end();
    }
  });

  it("postgres.js gives up the step, and its end too: the connection isn't lost to the pool", async () => {
    const sql = postgresJs({ ...server.address, max: 1, query_timeout: 0.1 });
    const app = newApp();
    const client = withStatements(sql, (text) =>
      text === "ROLLBACK" ? "SELECT pg_sleep(0.3); ROLLBACK" : text,
    );
    const { ask, untilBack } = openProcess({ client, close: () => sql.end() }, app);
    await ask();
    const { go, end } = await hold(app);
    try {
      expect((await ask()).ok).toBe(true);
      await go();
      await untilBack();
    } finally {
      await end();
      await sql.end({ timeout: 1 });
    }
  });
});
