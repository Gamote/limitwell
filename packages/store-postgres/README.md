# @limitwell/store-postgres

Keeps the counts of [Limitwell](https://github.com/Gamote/limitwell#readme) in Postgres, for all your servers together.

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

It makes the one table that it needs by itself. [Share counts in Postgres](https://github.com/Gamote/limitwell/blob/main/docs/stores/postgres.md) has the setup for postgres.js, and says how much a Postgres can take. [The reference](https://github.com/Gamote/limitwell/blob/main/docs/reference/postgres.md#postgres) lists all options.
