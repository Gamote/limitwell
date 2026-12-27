# Choose a limit

What goes wrong when one caller does too much?

| Someone                            | Use                             | Example                        |
| ---------------------------------- | ------------------------------- | ------------------------------ |
| Sends too many requests            | [`rate`](rate.md)               | `rate(100, { minutes: 1 })`    |
| Runs too much slow work at once    | [`concurrency`](concurrency.md) | `concurrency(2)`               |
| Guesses passwords or codes         | [`failures`](failures.md)       | `failures(5, { minutes: 15 })` |
| Uses more than their plan includes | [`quota`](quota.md)             | `quota(10_000, Every.MONTH)`   |

Most apps start with one `rate` for every request, and add the others where they need them.

## Declare them together

The names are yours:

<!-- ts
// reports.ts
export declare function makeReport(): Promise<string>;
-->

```ts
import { concurrency, defineLimits, rate } from "limitwell";
import { makeReport } from "./reports.ts";

const limits = defineLimits({
  perMinute: rate(100, { minutes: 1 }),
  openReports: concurrency(2),
});

// A page has to pass one limit
const page = await limits.take({ perMinute: "ada" });
if (page.ok) console.log("Here is your page");

// A report has to pass both
const report = await limits.run({ perMinute: "ada", openReports: "ada" }, () => makeReport());
if (report.ok) console.log(report.value);
```

Each call names the limits that it needs, and the caller for each. The others aren't checked.

## Check in one of three ways

| Call                                       | When                                                                                          |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| [`take`](../reference/calls.md#limitstake) | Before something quick, with a `rate` or a `quota`                                            |
| [`run`](../reference/calls.md#limitsrun)   | Around work that takes time or can fail, with any limit. `failures` and `concurrency` need it |
| [`hold`](../reference/calls.md#limitshold) | When the work ends somewhere else, such as a stream                                           |

## Change what a limit does

- [Block for longer](blocks.md) when someone doesn't stop
- [Count tokens or credits](costs.md) instead of requests
- [Let requests wait](waiting.md) instead of refusing them
- [Use several limits](several-limits.md) for one request
- [Offer plans](../guides/offer-plans.md) with a number for each

## See what you declared

`console.log(limits.explain())` [prints every limit in plain words](../reference/calls.md#limitsexplain), including the defaults that you didn't set.
