# Choose a store

A store keeps the counts. All limits that you declare together share one:

| Your app runs                                             | Use                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------ |
| As one process                                            | Memory, which is there by default                                  |
| As several processes, on several servers or on serverless | [Redis or Valkey](redis.md), also [as a cluster](redis-cluster.md) |
| The same, and Postgres is the database that you have      | [Postgres](postgres.md)                                            |
| With another database that all servers share              | [A store of your own](another-store.md)                            |

In memory, every process counts alone. If your app runs on four servers, a caller can get four times the number.

## Memory

There is nothing to set up. The counts live in your app, and a restart forgets them.

That is rarely what you want in production, so your log reminds you of it if `NODE_ENV` is `production`. If one process is all you have, say that you mean it:

```ts
import { defineLimits, memory, rate } from "limitwell";

export const limits = defineLimits({ perUser: rate(100, { minutes: 1 }) }, { store: memory() });
```

Each limit remembers [100,000 callers](../reference/settings.md#memory). When more come, it forgets the counts that matter least, so raise the number if you have more.

## When the store is away

A database can restart, and a network can break. Your app keeps answering meanwhile: every process counts alone, with the same numbers. When the store is back, it goes on with its own counts, and what was counted meanwhile isn't added.

Choose something else where that isn't enough:

```ts
import { defineLimits, rate, StoreDown } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  textMessages: rate(5, { hours: 1 }, { whenStoreDown: StoreDown.REFUSE }),
  callsToMaps: rate(1_000, { minutes: 1 }, { whenStoreDown: { countInProcess: 250 } }),
});
```

| Choose                    | For                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| The default               | Almost everything, and every login                                                          |
| `StoreDown.REFUSE`        | Requests that cost you money each, such as text messages                                    |
| `{ countInProcess: 250 }` | A total for all servers together. With four servers and 1,000 a minute, that is 250 each    |
| `StoreDown.ALLOW`         | Limits that nobody misses for a while. Never a login, where anyone could then guess forever |

Your log says [`STORE_DOWN`](../reference/notices.md#store-down) when it happens, and `STORE_BACK` when it's over.

## Go further

- [Go to production](../guides/go-to-production.md) with a short checklist
- [What still holds](../reference/guarantees.md#while-the-store-is-away) while the store is away
