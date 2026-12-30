# Share counts in Postgres

If your servers already share a Postgres, your counts can live there too. A caller who gets 100 requests a minute gets 100, whichever server answers.

```sh
pnpm add limitwell @limitwell/store-postgres pg
```

```ts
import { postgres } from "@limitwell/store-postgres";
import { defineLimits, rate } from "limitwell";
import { Pool } from "pg";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 1_000,
});
pool.on("error", (error) => console.error("Postgres:", error.message));

export const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { store: postgres(pool, { app: "shop" }) },
);
```

With TypeScript, add `@types/pg` too. Then [check each request](../getting-started.md#check-a-request) as with every other store.

The first request makes the table that the store needs, in a schema of its own called `limitwell`. All your apps can share it, since every key begins with the name of its `app`. Give your test system another name.

If your database user may not make tables, the log says so, and ends with the SQL. Run it once as a user who may, and `STORE_BACK` in the log says that it worked. To give your user the rights before the first release, see [Rights in Postgres](../reference/postgres.md#rights-in-postgres).

Keep the `error` listener. Without one, a connection that breaks while nobody uses it [ends your app](https://node-postgres.com/apis/pool#error).

Keep `connectionTimeoutMillis` too. By default, [`pg` waits without an end](https://node-postgres.com/apis/pool) for a server that doesn't answer. If it takes longer than a second to connect to yours, choose more.

Give the store this pool for itself, so that it never waits for the rest of your app. Each of your servers then has up to ten connections more. Set `max` if that is too many for your Postgres.

Your app starts even if it can't reach Postgres, and each server counts alone meanwhile. If Postgres goes silent, the first requests wait for half a second each, and those after them no more. Look for [`STORE_DOWN`](../reference/notices.md#store-down) in your log after the first release.

## With postgres.js

```sh
pnpm add limitwell @limitwell/store-postgres postgres
```

```ts
import { postgres } from "@limitwell/store-postgres";
import { defineLimits, rate } from "limitwell";
import postgresJs from "postgres";

const sql = postgresJs(process.env.DATABASE_URL ?? "postgres://localhost:5432/shop", {
  connect_timeout: 1,
});

export const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { store: postgres(sql, { app: "shop" }) },
);
```

Both packages call their function `postgres`, so one of them gets another name here.

It has to be postgres.js 4. Version 3 can lose all its connections for good when Postgres restarts, so the store refuses it when your app starts. If your app stays on version 3, make a pool of `pg` for the store.

## With Drizzle, Kysely or Prisma

They all stand on one of these two clients. Make a pool or an `sql` for the store as above, beside the one of your app.

`drizzle-kit push` can delete the table, since newer versions manage every schema by default. Name [the schemas of your app](https://orm.drizzle.team/docs/drizzle-config-file) in its settings:

```js
// drizzle.config.ts
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  schemaFilter: ["public"],
});
```

Prisma leaves the table alone.

## What works

|        | Works                                                            | Doesn't work                                                            |
| ------ | ---------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Server | Postgres 15 or later                                             | A standby server, where nobody can write                                |
| Client | A pool of `pg` from 8.11, or the `sql` of postgres.js from 4.1.1 | A single `Client` of `pg`, which has only one connection. postgres.js 3 |
| Pooler | PgBouncer in transaction or session mode                         | PgBouncer in statement mode, which allows no transactions               |

When a standby server takes over, your servers count there as soon as they reach it.

## Is Postgres enough?

It is for most apps. What to know before you choose it over [Redis](redis.md):

- **Time.** A request waits for two answers of Postgres, one after the other. Redis needs one. So keep your servers near their Postgres
- **One limit that everybody shares**, such as one with `everyone`. Your servers take turns at its count, so each request waits for all the other servers. That's fine for a few of them. With dozens, count in Redis
- **Writes.** Each request that passes writes a row, and one that is refused writes nothing. The rows also go into the log that your backups and standby servers get, which at 100 requests a second grows by several GB a day. [`wal_compression`](https://www.postgresql.org/docs/current/runtime-config-wal.html#GUC-WAL-COMPRESSION) can halve that
- **Space.** Plan 50 MB for 100,000 callers at one limit, and 200 MB if most of them use it up. What is over goes away by itself, a little with the requests that come later
- **Whose turn it is.** When requests [wait for a place](../limits/waiting.md), each server keeps the order of its own. Between servers, whoever asks at the right moment gets the place, so on a busy limit somebody can wait until they are refused

After a crash of Postgres, the counts of its last moments can be gone, which is about half a second. Limitwell doesn't let your requests wait for the disk. For the rest of your database, nothing changes.

## Several sets of limits

If you call `defineLimits` more than once, give each set a `name`, or they count together. If two sets with the same name use one pool, your app doesn't start, and the error says why. If each has a pool of its own, Limitwell can't notice it. They can share a store:

<!-- ts
import { postgres } from "@limitwell/store-postgres";
import { concurrency, defineLimits, rate } from "limitwell";
import { Pool } from "pg";
export { jobs, web };
const pool = new Pool();
-->
```ts
const store = postgres(pool, { app: "shop" });

const web = defineLimits({ perUser: rate(100, { minutes: 1 }) }, { name: "web", store });
const jobs = defineLimits({ perUser: concurrency(2) }, { name: "jobs", store });
```

## Go further

- [When Postgres is away](README.md#when-the-store-is-away), your app keeps answering
- [See which rights the store needs](../reference/postgres.md#rights-in-postgres), and [what it keeps in Postgres](../reference/postgres.md#what-is-stored-in-postgres)
