# Limit requests

`rate` limits how many requests someone can send per minute, per hour or in any other period. It fits everything that is quick, such as page views, API calls, emails or messages in a chat.

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
});

const answer = await limits.take({ perUser: "ada" });

if (answer.ok) console.log("Go ahead");
else console.log(`Try again in ${answer.retryAfterSeconds} seconds`);
```

`take` counts the request if there is room. A refused request isn't counted, so coming back too early never makes the wait longer.

## What the number means

Ada gets 100 requests in any 60 seconds, wherever you start to count. Each request counts for a minute and then makes room for another one:

| At       | Ada sends | What happens                                  |
| -------- | --------- | --------------------------------------------- |
| 12:00:10 | 60        | All pass                                      |
| 12:00:50 | 50        | 40 pass, and 10 are refused                   |
| 12:01:10 | 50        | All pass, since the first 60 are a minute old |

## Let people come back sooner

Whoever sends all 100 at once has to wait for a whole minute. With `burst`, room comes back one request at a time:

<!-- ts
import { defineLimits, rate } from "limitwell";
export { limits };
-->
```ts
const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }, { burst: 20 }),
});
```

Ada can now send 20 at once instead of 100, and then one more every 0.6 seconds. That suits a website, where a page loads many things at once and then nothing for a while.

In return, up to 119 requests can pass in a minute: 20 at once, and 99 more at the steady pace. Leave `burst` out where the number is a strict rule.

## Go further

- [Pick a number](../guides/pick-a-number.md) that fits what your users do today
- [Let requests wait](waiting.md) for room instead of refusing them
- [`rate()`](../reference/settings.md#rate) has every option
