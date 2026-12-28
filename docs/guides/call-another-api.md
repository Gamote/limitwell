# Call another API

Here you are the caller, and someone else has a limit for you. Slow yourself down before they do:

```ts
import { defineLimits, everyone, rate } from "limitwell";

const limits = defineLimits({
  orders: rate(440, { minutes: 1 }, { burst: 50, overLimit: { waitUpTo: { seconds: 5 } } }),
});

export async function loadOrder(id: string) {
  const answer = await limits.take({ orders: everyone });
  if (!answer.ok) throw new Error("Too many calls to the orders API are waiting");
  return fetch(`https://api.example.com/orders/${encodeURIComponent(id)}`);
}
```

This API allows 500 calls a minute. With a [`burst`](../limits/rate.md#let-people-come-back-sooner), at most 440 + 50 - 1 = 489 leave in a minute. The rest is room for calls that take longer to arrive than others.

`everyone` counts all your calls together, since you are one caller to them. If you have several servers, let them [share a store](../stores/README.md).

## When they answer 429

It can still happen, for example when another program uses your account. Pause the limit for the time in their answer:

<!-- ts
import { defineLimits, everyone, rate } from "limitwell";
const limits = defineLimits({ orders: rate(440, { minutes: 1 }, { burst: 50 }) });
declare const response: Response;
-->
```ts
if (response.status === 429) {
  const seconds = Number(response.headers.get("retry-after")) || 30;
  await limits.pause({ orders: everyone }, { seconds: Math.min(seconds, 3_600) });
}
```

No call leaves during the pause, on any of your servers. Afterwards your calls start again at the usual pace.

## Calls that can wait longer

A user waits for seconds, and a job at night can wait for hours. Both have to use the same limit, so make `waitUpTo` long enough for the job, and let users give up earlier:

<!-- ts
import { defineLimits, everyone, rate } from "limitwell";
export { answer };
-->
```ts
const limits = defineLimits({
  orders: rate(440, { minutes: 1 }, { burst: 50, overLimit: { waitUpTo: { hours: 1 } } }),
});

// For a user
const answer = await limits.take({ orders: everyone }, { signal: AbortSignal.timeout(5_000) });
```

Let the job [go through its list one by one](../limits/waiting.md#work-through-a-list). Then it takes only one place in the line, and your users hardly notice it.

## When they also limit calls at the same time

Some APIs say how many calls can run at once. Check both together:

<!-- ts
import { concurrency, defineLimits, everyone, rate } from "limitwell";
declare const url: string;
export { answer };
-->
```ts
const limits = defineLimits({
  orders: rate(440, { minutes: 1 }, { burst: 50, overLimit: { waitUpTo: { seconds: 5 } } }),
  openOrders: concurrency(10, { overLimit: { waitUpTo: { seconds: 5 } } }),
});

const answer = await limits.run({ orders: everyone, openOrders: everyone }, () => fetch(url));
```

At `openOrders`, ten calls run and 20 more wait. Any others are refused at once. For a longer line, set [`maxWaiting`](../reference/settings.md#overlimit).

## Go further

- [Keep to their number while your store is away](../stores/README.md#when-the-store-is-away)
