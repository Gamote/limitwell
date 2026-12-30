import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineLimits, everyone, type Notice, rate } from "limitwell";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { postgres } from "../src/index.ts";
import { openClient } from "../src/postgres-client.ts";
import { clientKinds, type OpenClient } from "./clients.ts";
import { newApp } from "./open-stores.ts";
import { type Address, askOnce, type PostgresServer, startServer } from "./servers.ts";

let server: PostgresServer;
let opened: OpenClient[] = [];
beforeAll(async () => {
  server = await startServer();
}, 60_000);
beforeEach(() =>
  askOnce(server.address, "BEGIN READ WRITE; DROP SCHEMA IF EXISTS limitwell CASCADE; COMMIT"),
);
afterEach(async () => {
  await Promise.all(opened.map(({ close }) => close()));
  opened = [];
});
afterAll(() => server?.close());

const [pg] = clientKinds;

function openLimits(address: Address, app: string, kind = pg, max = 10) {
  if (kind === undefined) throw new Error("No client");
  const client = kind.open(address, max);
  opened.push(client);
  const notices: Notice[] = [];
  const limits = defineLimits(
    { total: rate(100, { hours: 1 }), perUser: rate(100, { hours: 1 }) },
    { store: postgres(client.client, { app }), log: (notice) => void notices.push(notice) },
  );
  return { limits, notices };
}

describe.each(clientKinds)("with $name", (kind) => {
  it("ten servers that miss the table at the same moment make it once, and count together", async () => {
    const app = newApp();
    const servers = Array.from({ length: 10 }, () => openLimits(server.address, app, kind));
    const answers = await Promise.all(
      servers.flatMap(({ limits }) =>
        Array.from({ length: 20 }, () => limits.take({ total: everyone })),
      ),
    );
    expect(answers.filter(({ ok }) => ok)).toHaveLength(100);
    expect(servers.flatMap(({ notices }) => notices)).toEqual([]);
  });

  it("a table that somebody deletes while the app runs is made again, also by many at once", async () => {
    const { limits, notices } = openLimits(server.address, newApp(), kind);
    for (let round = 0; round < 5; round++) {
      const users = Array.from({ length: 1000 }, (_, i) => `${round}.${i}`);
      const answers = await Promise.all(users.map((user) => limits.take({ perUser: user })));
      expect(answers.every(({ ok }) => ok)).toBe(true);
      await askOnce(server.address, "DROP SCHEMA limitwell CASCADE");
    }
    expect(notices).toEqual([]);
  });
});

describe("a user with few rights", () => {
  /** Its name has to stand in quotes. */
  const user = { user: "web-app", password: "secret" };
  const page = readFileSync(
    join(import.meta.dirname, "../../../docs/reference/postgres.md"),
    "utf8",
  );
  /** Read from the documentation, so that what a reader copies is what the tests have. */
  const [create = "", grants = ""] = Array.from(
    page.matchAll(/```sql\n(CREATE SCHEMA[^`]+|GRANT[^`]+)```/g),
    ([, sql = ""]) => sql.replaceAll("your_user", '"web-app"'),
  );
  const ask = (sql: string) => askOnce(server.address, sql);
  beforeAll(() => ask(`CREATE ROLE "web-app" LOGIN PASSWORD '${user.password}'`));
  afterAll(() => ask('DROP OWNED BY "web-app"; DROP ROLE "web-app"'));

  // Over its one connection, the clean-up after the first request ends before the second does.
  const openProcess = () => openLimits({ ...server.address, ...user }, newApp(), pg, 1);
  const firstError = async ({ limits, notices } = openProcess()) => {
    for (let i = 0; i < 3; i++) expect((await limits.take({ total: everyone })).ok).toBe(true);
    return notices[0]?.message;
  };

  it("needs no more than the documentation says, also where the table is there already", async () => {
    for (let time = 0; time < 2; time++) {
      await ask(create);
      await ask(grants);
      expect(await firstError()).toBeUndefined();
    }
  });

  it.each([
    { what: "may not make the table", before: "" },
    {
      what: "may not see the schema",
      before: `${create}; REVOKE ALL ON SCHEMA limitwell FROM "web-app"`,
    },
    ...["SELECT", "INSERT", "UPDATE", "DELETE"].map((right) => ({
      what: `has no ${right}`,
      before: `${create}; ${grants}; REVOKE ${right} ON limitwell.counts FROM "web-app"`,
    })),
  ])("who $what finds in the log what to run, up to the end of the line", async ({ before }) => {
    await ask(before);
    const process = openProcess();
    const message = (await firstError(process)) ?? "";
    const [reason, sql = ""] = message.split("Run this once as a user who may: ");
    expect(reason).toMatch(/permission denied for (database|schema|table) /);
    await ask(sql);
    expect(await firstError()).toBeUndefined();
    await expect(process.limits.inspect({ total: everyone })).resolves.toBeDefined();
  });

  it("may make the table in a schema that somebody has made for it", async () => {
    await ask('CREATE SCHEMA limitwell AUTHORIZATION "web-app"');
    expect(await firstError()).toBeUndefined();
  });
});

it("a count is saved at a whole millisecond, since a fraction would make every row longer", async () => {
  const { limits } = openLimits(server.address, newApp());
  await limits.take({ total: everyone });
  const { rows } = await askOnce(server.address, "SELECT value FROM limitwell.counts");
  expect(rows).toEqual([{ value: expect.stringMatching(/^\{"t":\d{13},/) }]);
});

it.each(clientKinds)(
  "leaves the settings of the app's own connections alone: $name",
  async (kind) => {
    const { client, close } = kind.open(server.address, 1);
    const names = [
      "synchronous_commit",
      "statement_timeout",
      "idle_in_transaction_session_timeout",
      "transaction_isolation",
    ];
    const readSettings = async () => {
      const connection = await openClient(client)();
      const said = await connection.ask(names.map((name) => `SHOW ${name}`).join(";"));
      connection.giveBack();
      return said.map(([row]) => Object.values(row ?? {})[0]);
    };
    try {
      const before = await readSettings();
      const limits = defineLimits(
        { total: rate(1, { hours: 1 }) },
        { store: postgres(client, { app: newApp() }) },
      );
      expect((await limits.take({ total: everyone })).ok).toBe(true);
      expect((await limits.take({ total: everyone })).ok).toBe(false);
      expect(await readSettings()).toEqual(before);
    } finally {
      await close();
    }
  },
);

describe("a database with other settings than most", () => {
  const settings: [name: string, value: string][] = [
    ["default_transaction_isolation", "serializable"],
    ["default_transaction_read_only", "on"],
  ];
  const all = (change: (name: string, value: string) => string) =>
    askOnce(
      { ...server.address },
      `BEGIN READ WRITE; ${settings.map(([name, value]) => change(name, value)).join("; ")}; COMMIT`,
    );
  const database = () => server.address.database;
  beforeAll(async () => {
    const { rows } = await askOnce(server.address, "SHOW server_version_num");
    // From then on it is always on.
    if (rows[0].server_version_num < 190_000) settings.push(["standard_conforming_strings", "off"]);
    await all((name, value) => `ALTER DATABASE ${database()} SET ${name} = '${value}'`);
  });
  afterAll(() => all((name) => `ALTER DATABASE ${database()} RESET ${name}`));

  it.each(clientKinds)("counts exactly, over several servers: $name", async (kind) => {
    const app = newApp();
    const servers = Array.from({ length: 4 }, () => openLimits(server.address, app, kind));
    const answers = await Promise.all(
      servers.flatMap(({ limits }) =>
        Array.from({ length: 50 }, () => limits.take({ total: everyone })),
      ),
    );
    expect(answers.filter(({ ok }) => ok)).toHaveLength(100);
    expect(servers.flatMap(({ notices }) => notices)).toEqual([]);
  });

  it("takes every sign in a text as it is", async () => {
    const name = `it's \\' "$$" \\\\ ; -- é😀`;
    const client = clientKinds[0]?.open(server.address);
    if (client === undefined) throw new Error("No client");
    opened.push(client);
    const store = postgres(client.client, { app: newApp() });
    const call = { signal: new AbortController().signal };
    const reset = { process: name, number: 1, limits: [] };
    expect(await store.reset(reset, call)).toBe(false);
    const { rows } = await askOnce(server.address, "SELECT key FROM limitwell.counts");
    expect(rows.map(({ key }) => key)).toEqual([expect.stringContaining(`:call:${name}.1`)]);
  });
});
