# Limit usage per month

`quota` is for what a plan includes in a day, a week, a month or a year:

```sh
pnpm add limitwell @limitwell/store-redis ioredis
```

```ts
import { redis } from "@limitwell/store-redis";
import { Redis } from "ioredis";
import { defineLimits, Every, quota } from "limitwell";

const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  socketTimeout: 15_000,
});
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

const limits = defineLimits(
  { perMonth: quota(10_000, Every.MONTH) },
  { store: redis(client, { app: "shop" }) },
);

const answer = await limits.take({ perMonth: "ada" });

if (answer.ok) console.log(`${answer.limits.perMonth?.left} left this month`);
else console.log("Used up until the 1st");
```

Keep a quota in a [store](../stores/README.md) that outlives your app, such as Redis. In memory, every restart gives everyone the whole month again.

A month begins on the 1st at midnight, and a week on Monday. Use `Every.DAY`, `Every.WEEK` or `Every.YEAR` for the others. A quota can also begin [on a day of each customer](#begin-on-a-day-of-each-customer).

## Name a time zone

Midnight is in UTC unless you name another time zone for the limit:

<!-- ts
import { defineLimits, Every, quota } from "limitwell";
export { limits };
-->
```ts
const limits = defineLimits({
  perDay: quota(500, Every.DAY, { timeZone: "Europe/Berlin" }),
});
```

## Begin on a day of each customer

Someone who has paid since the 10th expects their month to begin on the 10th. `begins` is a function that says the day for a caller:

<!-- ts
import { defineLimits, Every, quota } from "limitwell";
export { answer };
-->
```ts
interface Customer {
  id: string;
  paidSince: Date | string;
}

const limits = defineLimits({
  perMonth: quota(10_000, Every.MONTH, { begins: (who: Customer) => who.paidSince }),
});

const answer = await limits.take({ perMonth: { id: "ada", paidSince: "2026-01-31" } });
```

Ada's month begins on the 31st at midnight. Where a month has no 31st, it begins on the last day. A week begins on the same day of the week as the date. A year begins on the same date, and for February 29 on February 28 in the years without one.

Take the day of the first payment, and not the start of the current billing period. That one can be another day each month, as `new Date()` is each day, and with another day the count begins again at 0. So never take the day from the request either, and expect everyone to start again once when you add `begins` to a quota that is in use.

If some customers have no such day yet, say what counts for them, such as `who.paidSince ?? who.signedUpOn`. Then their count begins again when they start to pay.

### Write the day

`begins` returns a day such as `"2026-01-31"`, a time with its offset such as `"2026-01-31T10:00:00Z"`, or a `Date`. A time and a `Date` count as the day that it is then in the time zone of the quota.

A database column that holds only a day is best read as text, such as `paid_since::text` in Postgres. Some clients turn it into a `Date` at midnight of your server's time zone, which can be the day before in the time zone of the quota.

A day before 1971 has to be such a text as well. A `Date` that early is nearly always one that was made from seconds, so Limitwell doesn't take it.

When Limitwell can't use what your function returns, the quota begins as it does without `begins`, and you find [`BEGINS_UNUSABLE`](../reference/notices.md#begins-unusable) in your log.

## Slow people down as well

Ada could use up her whole month in the first minute. Add a `rate`, and check both in one call:

<!-- ts
import { defineLimits, Every, quota, rate } from "limitwell";
export { answer };
-->
```ts
const limits = defineLimits({
  perMonth: quota(10_000, Every.MONTH),
  perMinute: rate(60, { minutes: 1 }),
});

const answer = await limits.take({ perMonth: "ada", perMinute: "ada" });
```

A request that is too fast doesn't count for the month.

## Quota or rate?

A quota starts again on a date, all at once. With `rate(10_000, { days: 30 })`, what Ada uses today comes back in 30 days.

Use a quota for plans and contracts, and a rate to protect your servers. Don't bill from a quota, but from what your own database has recorded.

## Go further

- [Offer plans](../guides/offer-plans.md) with a quota for each
- [Refuse while the store is away](../stores/README.md#when-the-store-is-away), if each request costs you money
- [`quota()`](../reference/settings.md#quota) has every option
