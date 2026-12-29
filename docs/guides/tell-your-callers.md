# Tell your callers

A refused caller wants to know what happened, and when to come back. Send status 429 with a [`Retry-After`](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3) header:

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
});

export async function check(userId: string) {
  const answer = await limits.take({ perUser: userId });
  if (answer.ok) return undefined;

  const { retryAfterMs, retryAfterSeconds } = answer;
  if (retryAfterMs === undefined) return { status: 429, headers: {}, body: "Try again later" };
  return {
    status: 429,
    headers: { "Retry-After": `${retryAfterSeconds}` },
    body: `Too many requests. Try again in ${Math.ceil(retryAfterMs / 1_000)} seconds`,
  };
}
```

The time is missing when nobody knows it, such as when [slow work](../limits/concurrency.md) is still running.

`retryAfterSeconds` is up to a fifth longer than it has to be, or a second or two for a short wait, and a little different each time. So programs that were refused together don't come back together. For people and for your own code, use the exact `retryAfterMs`.

## When it isn't a 429

If you use [costs](../limits/costs.md), `StoreDown.REFUSE` or `limits.close()`, look at `answer.reason` too. [Each reason](../reference/calls.md#reasons) has a status that fits.

## Say how much is left

A program that knows what it has left can slow down by itself:

<!-- ts
import { defineLimits, rate } from "limitwell";
const limits = defineLimits({ perUser: rate(100, { minutes: 1 }) });
const answer = await limits.take({ perUser: "ada" });
declare const response: { setHeader(name: string, value: number): void };
-->
```ts
const { perUser } = answer.limits;

if (perUser?.fullAgainMs !== undefined) {
  response.setHeader("X-RateLimit-Limit", perUser.size);
  response.setHeader("X-RateLimit-Remaining", perUser.left);
  // Seconds until the caller has the whole number again
  response.setHeader("X-RateLimit-Reset", Math.ceil(perUser.fullAgainMs / 1_000));
}
```

Never send these for a login, or you tell a guesser how many tries are left.

A page on another website reads only the headers that you name in [`Access-Control-Expose-Headers`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Access-Control-Expose-Headers). Without any CORS headers, it sees a network error instead of your 429.

## When the time is far away

A [quota](../limits/quota.md) can be weeks away from the next month. Say "until February 1" in place of a number of seconds, with the date that lies `retryAfterMs` ahead, and don't let your own code wait for it: a timer in Node that is set to a whole month ends at once.
