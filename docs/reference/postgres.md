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

While Postgres answers, at most ten connections of your pool are in use at the same time. A request that has waited for the `deadline` is decided [without Postgres](../stores/README.md#when-the-store-is-away), and Postgres ends its work there soon after.

## Rights in Postgres

The first request makes the table if it's missing. To do it yourself, such as in a migration, run this. What is there already stays as it is:

```sql
CREATE SCHEMA IF NOT EXISTS limitwell;
CREATE TABLE IF NOT EXISTS limitwell.counts (key text COLLATE "C" PRIMARY KEY, value text NOT NULL, until bigint NOT NULL);
CREATE INDEX IF NOT EXISTS counts_until_idx ON limitwell.counts (until);
```

If your app connects as a user who doesn't own the table, give this user the rights:

```sql
GRANT USAGE ON SCHEMA limitwell TO your_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON limitwell.counts TO your_user;
```

## What is stored in Postgres

Each caller has a row for each limit, and it [goes away by itself](guarantees.md#what-is-kept-about-a-caller). Callers are stored as a hash, so you see no IDs or addresses. That isn't a secret, though: whoever can read the table can try out every address and compare.

| Column  | What it holds                                                       |
| ------- | ------------------------------------------------------------------- |
| `key`   | The name of your app, that of the limit, and the hash of the caller |
| `value` | The [count](#how-a-count-is-written), as JSON                       |
| `until` | From when the row counts no more, in milliseconds since 1970        |

To let one caller begin anew, use [`limits.reset()`](calls.md#limitsreset) and not SQL: nobody can tell from a key whose it is.

Rows that are over are deleted after later requests, up to 1,000 at a time and about every ten seconds. You can delete them earlier yourself, but never one whose `until` is still to come: its caller would begin anew.

The store sets three things for its own transactions, and nothing else in your database changes: `synchronous_commit = off`, so that no request waits for the disk, `statement_timeout`, as long as the `deadline`, and `idle_in_transaction_session_timeout`, a second longer. For each key that it counts, it holds an [advisory lock](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS) until the transaction ends.

### How a count is written

Postgres writes the whole row again with every request that counts, so a count is kept short. At a limit of 100 a minute, this is a caller after one request:

```json
{ "t": 1798619419006, "c": [60000, 1], "k": [["9cc73b63759c", 1, 0, 0, [1], 60000, [1]]] }
```

`t` is when the count last changed, in milliseconds since 1970. The other times say how many milliseconds later something is, so this request counts for 60,000 more.

| Letter | What it holds                                                                                               |
| ------ | ----------------------------------------------------------------------------------------------------------- |
| `c`    | When requests stop counting, each after the one before, and their units                                     |
| `l`    | Units that come back at a steady pace, as with a [`burst`](settings.md#burst), and the microseconds for one |
| `s`    | The end of a [pause](calls.md#limitspause)                                                                  |
| `p`    | Open work, each with its name, its units and its end                                                        |
| `q`    | The period of a quota: its end, its length, the first request in it, and what is used                       |
| `b`    | A block: its end, how many there were in a row, and when that is forgotten                                  |
| `k`    | The last requests, so that none counts twice when it arrives again                                          |

This can change with a new version of Limitwell. The key does too then, so for as long as both versions run, each counts for itself.
