# Postgres store

Everything in `@limitwell/store-postgres`, by name. [Share counts in Postgres](../stores/postgres.md) has the setup for each client.

## `postgres()`

```js
postgres(client, options);
```

Keeps the counts in Postgres, for all your servers together.

```ts
import { postgres } from "@limitwell/store-postgres";
import { defineLimits, rate } from "limitwell";
import { Pool } from "pg";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 1_000,
});

const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { store: postgres(pool, { app: "shop" }) },
);
```

| Argument  | Type             | What it is                                    |
| --------- | ---------------- | --------------------------------------------- |
| `client`  | `PostgresClient` | A pool of `pg`, or the `sql` of postgres.js 4 |
| `options` | object           | See below                                     |

| Option     | Type                               | Default       | What it does                                   |
| ---------- | ---------------------------------- | ------------- | ---------------------------------------------- |
| `app`      | `string`                           | required      | The name of your app. Every key begins with it |
| `deadline` | [`Duration`](settings.md#duration) | half a second | The longest that a request waits for an answer |

Returns a store for [`defineLimits()`](settings.md#definelimits). It never closes your client.

An `app` has up to 64 letters, digits, `.`, `_` and `-`.

While Postgres answers, at most ten connections of your pool are in use for requests at the same time, and now and then one more, which deletes what is over. A request that has waited for the `deadline` is decided [without Postgres](../stores/README.md#when-the-store-is-away), and Postgres ends its work there soon after.

## Rights in Postgres

The first request makes a schema called `limitwell`, and the table of the store in it. If your database user may not make a schema, run this once as a user who may:

```sql
CREATE SCHEMA IF NOT EXISTS limitwell;
GRANT USAGE, CREATE ON SCHEMA limitwell TO your_user;
```

The store then makes its table by itself, so you need no migration for it. The table can change with a new version of Limitwell.

If your user may not make tables at all, start your app once. The log says what is missing, and ends with the SQL to run. The same helps when several apps share the table, each with a database user of its own.

## What is stored in Postgres

Each caller has a row for each limit, and it [goes away by itself](guarantees.md#what-is-kept-about-a-caller). What is over is deleted along with later requests, so an app that gets none keeps its last rows.

Callers are stored as a hash, so you see no IDs or addresses. That isn't a secret, though: whoever can read the table can try out every address and compare. Beside the hash of a quota with [`begins`](../limits/quota.md#begin-on-a-day-of-each-customer) stands the day on which it begins, such as `31`.

Don't read or change the rows with SQL. [`limits.inspect()`](calls.md#limitsinspect) shows what a caller has left, and [`limits.reset()`](calls.md#limitsreset) lets them begin anew.

What the rows hold can change with a new version of Limitwell. Every count then begins anew, and for as long as both versions run, each counts for itself.

What the store sets, it sets for its own transactions alone, so nothing else in your database changes. They don't wait for the disk, and a timeout ends them soon after the `deadline`. For each key that it counts, a transaction holds an [advisory lock](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS) until it ends.
