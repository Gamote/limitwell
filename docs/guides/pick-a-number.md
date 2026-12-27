# Pick a number

A limit that is too low refuses people who did nothing wrong, and one that is too high protects nothing. So guess first, watch, and only then switch it on.

## Guess

For people in a browser, count the requests of your busiest page. Multiply them by the pages that someone in a hurry opens in a minute, and double the result. With 8 requests and 10 pages, that is 160.

For programs that use your API, start from what your app can take, and give each customer a small part of it. If it can take 5,000 requests a minute, start with 500.

If many people share one caller, as an office shares an address, the number has to be enough for all of them.

## Watch

With `OverLimit.LOG_ONLY`, a limit counts and refuses nobody:

```ts
import { defineLimits, OverLimit, rate } from "limitwell";

export const limits = defineLimits({
  perUser: rate(160, { minutes: 1 }, { overLimit: OverLimit.LOG_ONLY }),
});
```

Your log says [`WOULD_REFUSE`](../reference/notices.md#would-refuse) when it would have refused someone, and once an hour how many times. [Metrics](watch-your-limits.md) show it at any moment, in `limitwell_decisions_total` with the outcome `WOULD_REFUSE`. To see whom, add [an observer](watch-your-limits.md#who-was-refused).

Let it run for a week, so that you see the busy days and the quiet ones.

## Decide

| You see                             | It means                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------- |
| A few callers with thousands each   | The number is good                                                               |
| Many callers who are a little over  | The number is too low                                                            |
| One caller with nearly all refusals | Many people count as one. [Look at your proxy](identify-callers.md#ip-addresses) |

When you are happy with the number, take `overLimit` out, and the limit begins to refuse.

Never watch a login this way. Anyone could guess passwords in the meantime.

## Try a smaller number later

Leave the limit that you have, and put a second one beside it that only reports:

<!-- ts
import { defineLimits, OverLimit, rate } from "limitwell";
export { answer };
-->
```ts
const limits = defineLimits({
  perUser: rate(160, { minutes: 1 }),
  perUserSoon: rate(120, { minutes: 1 }, { overLimit: OverLimit.LOG_ONLY }),
});

const answer = await limits.take({ perUser: "ada", perUserSoon: "ada" });
```

## Go further

- [Change limits in an emergency](change-limits-in-an-emergency.md), if a number turns out to be wrong
- [Tell your callers](tell-your-callers.md) what the number is
