# Write your own store

You need this only if your counts can't live in memory, [Redis, Valkey](redis.md) or [Postgres](postgres.md), such as when another database is all you have.

Your store reads a few short texts and saves them again. Limitwell does everything else: it counts, decides who gets in, and knows a request that arrives twice. What the texts say never matters to you.

## A whole store

This one keeps the counts in a file, with the SQLite that comes with Node:

```ts
// sqlite.ts
import type { DatabaseSync } from "node:sqlite";
import { defineStore } from "limitwell/store";

export function sqlite(db: DatabaseSync, readTime = Date.now) {
  // Wait for other processes, half a second at most.
  db.exec(`
    PRAGMA busy_timeout = 500;
    CREATE TABLE IF NOT EXISTS counts (key TEXT PRIMARY KEY, value TEXT NOT NULL, until INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS counts_until ON counts (until);
  `);
  const read = db.prepare("SELECT value FROM counts WHERE key = ?");
  const save = db.prepare("REPLACE INTO counts (key, value, until) VALUES (?, ?, ?)");
  const forget = db.prepare(
    "DELETE FROM counts WHERE key IN (SELECT key FROM counts WHERE until < ? LIMIT 10)",
  );

  return defineStore({
    name: "SQLite",
    change(keys, decide) {
      db.exec("BEGIN IMMEDIATE"); // BEGIN alone locks at the first write, which is too late
      try {
        const now = readTime();
        const values = keys.map((key) => read.get(key)?.value);
        for (const { key, value, until } of decide(values, now)) save.run(key, value, until);
        forget.run(now);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  });
}
```

Pass it like any other store:

```ts
// limits.ts
import { DatabaseSync } from "node:sqlite";
import { defineLimits, rate } from "limitwell";
import { sqlite } from "./sqlite.ts";

const db = new DatabaseSync("counts.db");

export const limits = defineLimits({ perUser: rate(100, { minutes: 1 }) }, { store: sqlite(db) });
```

All processes on this computer that open the file now count together. While SQLite works or waits for another process, your whole app waits with it, since `node:sqlite` answers before anything else runs. Your app closes the file itself, after [`limits.close()`](../reference/calls.md#limitsclose).

## What `change` has to do

Limitwell calls `change(keys, decide, { signal, deadlineMs })` for one request, or for several together. Whoever needs a key that is in use waits in your app until that call has ended, and then goes with all others who wait. So each server has at most ten calls under way, never two for the same key, and a pool of ten connections is enough. `change` can be `async`. Do all of this in one step, which in most databases is a transaction, on a connection that no other call uses meanwhile:

1. Lock the keys, also those under which there is nothing yet
2. Read the time, from the database if several servers use it
3. Read the text under each key
4. Call `decide` with the texts and the time, and save every row that it returns
5. Commit, and only then return

| Name         | What it is                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------- |
| `keys`       | Texts, each of them once. Up to 50, or more if a single request needs more                        |
| `decide`     | Takes the texts in the order of `keys`, and the time in milliseconds since 1970                   |
| `signal`     | Is aborted after half a second, or after the `deadline` that you write beside `change`            |
| `deadlineMs` | That time in milliseconds, for a database that can end a step by itself                           |
| `key`        | Where to save a row that `decide` returned. Always one of `keys`                                  |
| `value`      | The text to save there. Empty if there is nothing left to keep                                    |
| `until`      | When you may delete the row, in whole milliseconds since 1970. 0 if there is nothing left to keep |

Where there is nothing under a key, give `decide` a `null` or `undefined` in its place. It returns an empty list if nothing changes. A row with an empty `value` can be saved or deleted, either is right. Lock the keys in the order in which they come, and two requests never wait for each other in a circle.

The read has to see what others saved while you waited for the lock. In Postgres it does if it's a statement of its own, and [the isolation level](https://www.postgresql.org/docs/current/transaction-iso.html) is `READ COMMITTED`.

If something fails, undo the whole step and throw. If a connection to a server is lost, also one of several, throw this:

<!-- ts
declare const error: unknown;
-->
```ts
import { NoConnection } from "limitwell/store";

throw new NoConnection("No connection to the database", { cause: error });
```

Limitwell then leaves your store alone at once, and asks within milliseconds whether it is back. After any other error, the next requests still ask your store, until several have failed. Your app keeps answering meanwhile, as it does [when any store is away](README.md#when-the-store-is-away). The log shows the message with its `cause`.

When `signal` is aborted, the request has gone on without your store. The call still has to end, or it keeps its connection for ever. If a server doesn't answer at all, throw `NoConnection` before that, since later nobody hears it.

### Without a transaction

Some databases have no transactions, or can't lock a key that has no row. Look for a write that saves all rows of a request together, or none if one of them has changed since you read it, also one that wasn't there yet. Then try until it succeeds:

<!-- ts
interface Row { value: string; version: number }
declare function read(keys: readonly string[]): Promise<{ now: number; rows: (Row | undefined)[] }>;
declare function saveIfUnchanged(rows: unknown, changed: unknown): Promise<boolean>;
-->
```ts
import { setTimeout } from "node:timers/promises";
import { defineStore } from "limitwell/store";

export const store = defineStore({
  name: "My database",
  async change(keys, decide, { signal }) {
    while (!signal.aborted) {
      const { now, rows } = await read(keys);
      const changed = decide(
        rows.map((row) => row?.value),
        now,
      );
      if (changed.length === 0 || (await saveIfUnchanged(rows, changed))) return;
      await setTimeout(Math.random() * 10); // or the same process wins every time
    }
    throw signal.reason;
  },
});
```

`read` and `saveIfUnchanged` are for you to write:

- Read all rows with one command. Then they are of the same moment, and there is nothing to check when `decide` returns an empty list
- Read the time with the rows or after them. If it is older than they are, too many get in
- Give each call a connection of its own, if your client remembers on the connection what was read

At one count that everybody uses, only about one of your servers gets through in two round trips to the database, with all requests that wait there. Whoever doesn't make it in time goes on without your store.

If your database has no such write, use another one. Two requests at the same moment would both take the last place.

## The table

Every app needs a table of its own. Two apps with limits of the same name would otherwise count together.

`key` holds letters, digits and a few signs, mostly fewer than 100. Your callers are in it as a hash, which isn't a secret: whoever can read the table can try out every address and compare. Small and large letters have to be different.

`value` is a few hundred characters for most callers, and up to about 2,000 for a busy one. At a limit on open work it grows with the work that one caller has open, by about 37 characters each. Use a type without a small limit, since a text that is cut off can't be read again.

Delete a row once its `until` is over, and never before. You can take your time, since what is still there counts no more. But nobody else deletes it, so without a clean-up the table only grows. If your database can do it by itself, let it keep each row for `until` minus the time that you gave `decide`, which is always more than 0, and delete those with an empty `value`.

## Test it

Limitwell brings the tests that its own stores pass. They work with any test runner. If yours stops a test after a few seconds, as Vitest does after five, give each one a minute. The one in Node needs no setting:

```ts
// sqlite.test.ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { storeSuite } from "limitwell/store-suite";
import { sqlite } from "./sqlite.ts";

const file = join(mkdtempSync(join(tmpdir(), "counts-")), "counts.db");

function openStores(servers: number) {
  const connections = Array.from({ length: servers }, () => new DatabaseSync(file));
  let aheadMs = 0; // each test begins with the right time
  return {
    stores: connections.map((db) => sqlite(db, () => Date.now() + aheadMs)),
    moveClock: (ms: number) => void (aheadMs += ms),
    close: () => connections.forEach((db) => db.close()),
  };
}

for (const { name, run } of storeSuite) {
  it(name, (test) => run(openStores, test));
}
```

```sh
node --test sqlite.test.ts
```

Some tests play several servers that share your store. So open as many as they ask for, each with a connection of its own. `openStores` and `close` can be `async`.

`moveClock` moves the time of your store on, or back if `ms` is below 0. That is what `readTime` is for in the store above. Without `moveClock`, about a fifth of the tests are skipped, and the others take up to a minute, because they wait until limits are over.

### With several processes

The tests run in one process. A store that never waits, such as the one for SQLite, has nobody beside it there. So try it with several processes too, each with many requests at once:

```ts
// try.ts
import { DatabaseSync } from "node:sqlite";
import { defineLimits, everyone, rate, StoreDown } from "limitwell";
import { sqlite } from "./sqlite.ts";

const db = new DatabaseSync("try.db");
const total = rate(100, { hours: 1 }, { whenStoreDown: StoreDown.REFUSE });
const limits = defineLimits({ total }, { store: sqlite(db) });

const requests = Array.from({ length: 50 }, () => limits.take({ total: everyone }));
const answers = await Promise.all(requests);
console.log(answers.filter(({ ok }) => ok).length);
db.close();
```

```sh
for i in 1 2 3 4; do node try.ts & done; wait
```

If the four numbers add up to more than 100, two requests got in each other's way. If the log says [`STORE_DOWN`](../reference/notices.md#store-down), some calls failed or took longer than half a second. The counts stay for an hour, so delete the file before you try again.

### What the tests can't see

They pass, and your store is still wrong, if it

- uses a client that connects again by itself and then sends the write, for the first time or once more. The new connection knows of no lock and of nothing that was read, so too many get in
- locks the rows that it finds, as `SELECT … FOR UPDATE` does, and nothing for a new caller, who has none
- reads the time before the lock, or before the rows where there is none, since each single answer is then still right for some moment within its call
- takes the time from your servers although their clocks differ
- cuts off long keys or long texts
- never deletes a row
- lets a broken connection end your app, or throws something else than `NoConnection` for it

## When Redis is the better choice

Servers that use the same count take turns in your database, and each turn reads and writes the whole text. That is fine for a limit for each caller. It gets slow where one count is used by everybody at once: a limit that hundreds of servers share, or one with hundreds of pieces of work open. [Redis](redis.md) does the same in less time.

## Go further

- [The store for Postgres](https://github.com/Gamote/limitwell/tree/main/packages/store-postgres/src) is made with `defineStore()` too, if you look for a larger example
- [A store without `defineStore()`](without-define-store.md), for a place that counts by itself, or for two stores on one table
