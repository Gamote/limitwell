# Change limits in an emergency

A limit refuses people it shouldn't, and a new release takes half an hour. Build in two switches before that happens: one changes a number, and the other lets everyone through.

## Build in the switches

Your app reads both every five seconds, here from the Redis that has your counts. If yours are in Postgres, [a small table](#with-postgres) does the same:

```sh
pnpm add limitwell @limitwell/store-redis ioredis
```

```ts
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { defineLimits, Override, rate } from "limitwell";

const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  socketTimeout: 15_000,
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

let perUser = 100;
let override: Override | undefined;

async function readSwitches() {
  if (client.status !== "ready") {
    override = undefined;
    return;
  }
  const number = Number((await client.get("{shop}:perUser")) ?? 100);
  if (number > 0) perUser = number;
  const value = await client.get("{shop}:override");
  override = value === Override.LOG_ONLY || value === Override.OFF ? value : undefined;
}

function read() {
  readSwitches().catch((error) => console.error("Switches:", error.message));
}
client.once("ready", read);
setInterval(read, 5_000).unref();

export const limits = defineLimits(
  { perUser: rate(() => perUser, { minutes: 1 }, { fallback: 100 }) },
  { store: redis(client, { app: "shop" }), override: () => override },
);
```

Limitwell calls both functions for every request, so they return what is there already. The names in Redis begin as Limitwell's own do, so a Redis user with [only the rights that Limitwell needs](../reference/redis.md#rights-in-redis) can read them too. A row in your database or a feature flag does the same.

With node-redis, ask for `client.isReady` in place of `client.status`, and call `read()` once after `connect()`.

Try both commands below once today, and not for the first time in an emergency.

## Change one number

This command changes the number on all servers, within seconds:

```sh
redis-cli set "{shop}:perUser" 300
```

With `redis-cli del "{shop}:perUser"`, the 100 in your code holds again. While Redis is away, each server keeps the number that it read last, and so it does when you mistype one.

When a number at least doubles or halves, everyone starts at zero once, and [sometimes with a smaller change too](../reference/settings.md#size).

## Let everyone through

While you don't know yet which limit is wrong, refuse nobody:

```sh
redis-cli set "{shop}:override" LOG_ONLY EX 3600
```

It ends by itself after an hour, in case nobody remembers. To end it earlier, run `redis-cli del "{shop}:override"`. If Redis goes away, your limits work as written again.

| Value      | What happens                    |
| ---------- | ------------------------------- |
| `LOG_ONLY` | Limits count and refuse nobody  |
| `OFF`      | Limits neither count nor refuse |

Use `LOG_ONLY`, since it shows you when it's safe to go back. [Metrics](watch-your-limits.md) say at any moment how many requests would have been refused, in `limitwell_decisions_total` with the outcome `WOULD_REFUSE`. Your log says it only [once an hour](../reference/notices.md#would-refuse), so its silence in between means nothing.

## With Postgres

Make a table for the switches:

```sql
CREATE TABLE switches (name text PRIMARY KEY, value text NOT NULL, until timestamptz NOT NULL DEFAULT 'infinity');
```

```ts
import { postgres } from "@limitwell/store-postgres";
import { defineLimits, Override, rate } from "limitwell";
import { Pool } from "pg";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 1_000,
});
pool.on("error", (error) => console.error("Postgres:", error.message));

let perUser = 100;
let override: Override | undefined;
let overrideUntil = 0;

async function readSwitches() {
  const { rows } = await pool.query("SELECT name, value, until FROM switches WHERE until > now()");
  const find = (name: string) => rows.find((row) => row.name === name);
  const number = Number(find("perUser")?.value ?? 100);
  if (number > 0) perUser = number;
  const found = find("override");
  override = Object.values(Override).find((value) => value === found?.value);
  overrideUntil = Number(found?.until ?? 0);
}

function read() {
  readSwitches().catch((error) => console.error("Switches:", error.message));
}
read();
setInterval(read, 5_000).unref();

export const limits = defineLimits(
  { perUser: rate(() => perUser, { minutes: 1 }, { fallback: 100 }) },
  {
    store: postgres(pool, { app: "shop" }),
    override: () => (Date.now() < overrideUntil ? override : undefined),
  },
);
```

The pool is [the store's own](../stores/postgres.md), and one short query every five seconds doesn't get in its way.

This changes the number:

```sql
INSERT INTO switches VALUES ('perUser', '300')
ON CONFLICT (name) DO UPDATE SET value = excluded.value, until = excluded.until;
```

And this lets everyone through for an hour, also if Postgres goes away meanwhile:

```sql
INSERT INTO switches VALUES ('override', 'LOG_ONLY', now() + interval '1 hour')
ON CONFLICT (name) DO UPDATE SET value = excluded.value, until = excluded.until;
```

To take one back, run `DELETE FROM switches WHERE name = 'perUser'`, or the same with `'override'`.

## Keep your login out of it

With its limits off, anyone could guess passwords for as long as the emergency lasts. The switch holds for one `defineLimits`, so give your login a set of its own, as [Protect a login](protect-a-login.md) does.

## When someone attacks you

Set [a smaller number](#change-one-number). It can start everyone at zero once, and then an attacker gets the smaller number once more.

A flood from many addresses has to be stopped in front of your app, such as by your CDN. By the time Limitwell sees a request, it has reached you already.
