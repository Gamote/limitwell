# Keep counts in Postgres

If Postgres is the one database that all your servers share, your counts can live there. This page has the whole store to copy. What each part has to do, and why, is in [Write your own store](another-store.md).

```sh
pnpm add limitwell pg
```

Make a table for each app:

```sql
CREATE TABLE counts (key text PRIMARY KEY, value text NOT NULL, until bigint NOT NULL);
CREATE INDEX ON counts (until);
```

## The store

```ts
// postgres.ts
import { defineStore, NoConnection } from "limitwell/store";
import { DatabaseError, type Pool } from "pg";

export function postgres(pool: Pool) {
  return defineStore({
    name: "Postgres",
    async change(keys, decide) {
      const client = await pool.connect().catch(whenLost);
      client.on("error", ignore);
      const ask = (sql: string, ...values: unknown[]) => client.query(sql, values).catch(whenLost);
      let isDone = false;
      try {
        await ask("BEGIN");
        await ask(
          "SELECT pg_advisory_xact_lock(hashtextextended(key, 0)) FROM unnest($1::text[]) AS key",
          keys,
        );
        const { rows } = await ask(
          `SELECT value, extract(epoch FROM clock_timestamp())::float8 * 1000 AS now
           FROM unnest($1::text[]) WITH ORDINALITY AS asked (key, place)
           LEFT JOIN counts USING (key) ORDER BY place`,
          keys,
        );
        const changed = decide(
          rows.map((row) => row.value),
          rows[0].now,
        );
        if (changed.length > 0)
          await ask(
            `INSERT INTO counts (key, value, until)
             SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[])
             ON CONFLICT (key) DO UPDATE SET value = excluded.value, until = excluded.until`,
            changed.map((row) => row.key),
            changed.map((row) => row.value),
            changed.map((row) => row.until),
          );
        await ask("COMMIT");
        isDone = true;
      } finally {
        client.off("error", ignore);
        client.release(!isDone); // closes the connection after a failure, which undoes the step
      }
    },
  });
}

/** Whoever waits for an answer hears of the lost connection already. */
function ignore() {}

function whenLost(error: unknown): never {
  if (error instanceof DatabaseError) throw error;
  throw new NoConnection("No connection to Postgres", { cause: error });
}
```

## The pool

Give the store a pool of its own, so that it never waits for the rest of your app:

```ts
// limits.ts
import { defineLimits, rate } from "limitwell";
import { Pool } from "pg";
import { postgres } from "./postgres.ts";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 1_000,
  statement_timeout: 1_000,
  idle_in_transaction_session_timeout: 1_000,
});
pool.on("error", (error) => console.error("Postgres:", error.message));

export const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { store: postgres(pool) },
);
```

A request waits half a second for your store and then goes on without it. By default, neither [`pg`](https://node-postgres.com/apis/pool) nor [Postgres](https://www.postgresql.org/docs/current/runtime-config-client.html) ever gives up. A server that stops in the middle of a transaction would then keep its lock, and every other one would wait. With the three timeouts, all of this ends after a second.

Keep the `error` listener. Without one, a connection that breaks while nobody uses it [ends your app](https://node-postgres.com/apis/pool#error).

## The clean-up

Nobody else deletes what is over. Run this every minute or so, from one of your servers or from all of them:

```sql
DELETE FROM counts WHERE key IN (
  SELECT key FROM counts
  WHERE until < (extract(epoch FROM now()) * 1000)::bigint
  ORDER BY until LIMIT 1000 FOR UPDATE SKIP LOCKED
);
```

## If you change something

These four changes look right, and they work while you try them alone. With many requests at the same moment, they don't:

- `SELECT … FOR UPDATE` in place of the lock. It locks the rows that it finds, and a new caller has none. So nobody waits, and too many get in
- The lock and the read in one statement. A statement sees [what was saved when it began](https://www.postgresql.org/docs/current/transaction-iso.html), so this one waits and then reads what was there before. For the same reason, leave the isolation level at `READ COMMITTED`, which is the default
- `now()` in place of `clock_timestamp()`. It's [the time when the transaction began](https://www.postgresql.org/docs/current/functions-datetime.html), and that was before it waited. So callers are refused who have room
- A connection without `client.on("error", …)`. The pool listens for errors only while a connection rests in it. If one breaks while your store uses it, Node ends your app

The tests below notice the first two, and can't see the others.

## Test it

Run Limitwell's [tests for stores](another-store.md#test-it) against an empty database, with a pool for each server that they play:

```ts
// postgres.test.ts
import { it } from "node:test";
import { storeSuite } from "limitwell/store-suite";
import { Pool } from "pg";
import { postgres } from "./postgres.ts";

function openStores(servers: number) {
  const pools = Array.from({ length: servers }, () => {
    return new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  });
  return {
    stores: pools.map(postgres),
    close: () => Promise.all(pools.map((pool) => pool.end())),
  };
}

for (const { name, run } of storeSuite) {
  it(name, (test) => run(openStores, test));
}
```

Leave out the three timeouts here. Some tests send 1,000 requests at once, and the last of them may wait longer than a second.
