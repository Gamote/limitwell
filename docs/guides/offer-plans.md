# Offer plans

Write a number for each plan:

```ts
import { defineLimits, Every, quota, rate } from "limitwell";

const limits = defineLimits({
  perMinute: rate({ free: 60, paid: 1_000 }, { minutes: 1 }),
  perMonth: quota({ free: 10_000, paid: 500_000 }, Every.MONTH),
});

const ada = { id: "ada", plan: "free" } as const;
const answer = await limits.take({ perMinute: ada, perMonth: ada });

if (answer.ok) console.log(`${answer.limits.perMonth?.left} left this month`);
else if (answer.limit === "perMonth") console.log("Your plan is used up");
else console.log(`Try again in ${answer.retryAfterSeconds} seconds`);
```

The names of the plans are yours. The caller is now an object with an `id` and a `plan`.

Take the plan from your own database, and never from the request. Otherwise everyone is on your best plan. And keep the monthly count [in a store](../stores/README.md) that outlives your app, or every restart begins the month again.

## Visitors without an account

They are a plan too:

<!-- ts
import { addressKey, defineLimits, Every, quota, rate, skip } from "limitwell";
declare const user: { id: string; plan: "free" | "paid" } | null;
declare const ip: string;
export { answer };
-->
```ts
const limits = defineLimits({
  perMinute: rate({ visitor: 300, free: 60, paid: 1_000 }, { minutes: 1 }),
  perMonth: quota({ free: 10_000, paid: 500_000 }, Every.MONTH),
});

const answer = await limits.take({
  perMinute: user ?? { id: addressKey(ip), plan: "visitor" },
  perMonth: user ?? skip,
});
```

Their number is larger than the one of the free plan, since a whole office can share one address. It doesn't protect your login, which needs [limits of its own](protect-a-login.md).

`skip` leaves visitors out of the monthly limit.

## When someone changes their plan

A quota keeps its count. Whoever has used 10,000 and upgrades has 490,000 left this month.

A rate starts at zero when its number at least doubles or halves, and [sometimes with a smaller change](../reference/settings.md#size). So an upgrade works at once, even for someone who was refused a moment ago.

## A number for each customer

Large customers often have a number of their own. Pass a function that reads it from the caller:

```ts
import { defineLimits, rate } from "limitwell";

interface Customer {
  id: string;
  perMinute: number;
}

const limits = defineLimits({
  perCustomer: rate((customer: Customer) => customer.perMinute, { minutes: 1 }, { fallback: 100 }),
});

const answer = await limits.take({ perCustomer: { id: "acme", perMinute: 2_500 } });

console.log(answer.ok);
```

`fallback` is the number when the function fails or finds none. The function has to return the number at once. It can't wait for a database, and an `async` one always gets the `fallback`. So load the customer first, with their number, and pass them on:

<!-- ts
import { defineLimits, rate } from "limitwell";
interface Customer {
  id: string;
  perMinute: number;
}
declare function findCustomer(key: string): Promise<Customer>;
declare const key: string;
const limits = defineLimits({
  perCustomer: rate((customer: Customer) => customer.perMinute, { minutes: 1 }, { fallback: 100 }),
});
export { answer };
-->
```ts
const customer = await findCustomer(key); // your own code
const answer = await limits.take({ perCustomer: customer });
```

## If you promise a number

Make the period in your code a little shorter than the one that you promise. For 1,000 a minute, write `rate(1_000, { seconds: 59 })`, and for an hour, `{ minutes: 59 }`.

Without that, someone whose job sends all 1,000 at the start of each minute loses every second batch. A request counts for the whole period, and in large numbers [a little longer](../reference/guarantees.md#what-always-holds). So the last batch still counts when the next one comes.

With 59 seconds, every batch gets in. In return, two of them can pass within one minute.

## Go further

- [Limit usage per month](../limits/quota.md) in your customers' time zone, or from the day on which each of them began to pay
- [Tell your callers](tell-your-callers.md) how much they have left
