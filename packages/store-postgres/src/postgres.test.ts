import { LimitError } from "limitwell";
import { Client, Pool } from "pg";
import postgresJs from "postgres";
import { describe, expect, it } from "vitest";
import { type PostgresOptions, postgres } from "./postgres.ts";
import type { PostgresClient } from "./postgres-client.ts";

/** It connects only when somebody asks it something. */
const client: PostgresClient = new Pool();

describe("postgres()", () => {
  it.each(["", "a:b", "a b", "ä", "a".repeat(65), undefined, 5])("refuses the app %j", (app) => {
    const open = () => postgres(client, { app } as PostgresOptions);
    expect(open).toThrow(LimitError);
    expect(open).toThrow(/part of every key.*app: "shop"/);
  });

  it.each([
    { what: "nothing", wrong: undefined },
    { what: "an address", wrong: "postgres://localhost" },
    { what: "the settings of a pool", wrong: { connectionString: "postgres://localhost" } },
    { what: "a single client of pg", wrong: new Client() },
    { what: "a function without connections of its own", wrong: () => "" },
  ])("refuses $what as a client", ({ wrong }) => {
    const open = () => postgres(wrong as unknown as PostgresClient, { app: "shop" });
    expect(open).toThrow(LimitError);
    expect(open).toThrow(/a pool of pg, such as new Pool\(\), or the `sql` of postgres.js 4/);
  });

  it("refuses postgres.js 3, whose connections don't all come back when Postgres restarts", () => {
    const { reserve } = postgresJs();
    const open = () => postgres({ reserve } as unknown as PostgresClient, { app: "shop" });
    expect(open).toThrow(LimitError);
    expect(open).toThrow(/`sql` of postgres.js 3.*Use version 4, or a pool of pg/);
  });

  it("refuses options that it doesn't know, no options at all, and a deadline without a unit", () => {
    const open = (options: unknown) => () => postgres(client, options as PostgresOptions);
    expect(open({ app: "shop", table: "x" })).toThrow(/table/);
    expect(open(undefined)).toThrow(LimitError);
    expect(open({ app: "shop", deadline: 500 })).toThrow(/`deadline` is 500/);
  });

  it("lets a request wait as long as the app says", () => {
    const deadline = { seconds: 2 };
    expect(postgres(client, { app: "shop", deadline }).deadline).toBe(deadline);
  });

  it("tells which counts it has, for each app of a client", () => {
    const sql = postgresJs();
    expect(postgres(sql, { app: "shop" }).keptIn?.()).toEqual({ client: sql, name: "shop" });
  });
});
