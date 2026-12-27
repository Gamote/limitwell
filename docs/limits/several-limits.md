# Use several limits at once

Name every limit that the request has to pass, in one call:

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perTeam: rate(1_000, { minutes: 1 }),
});

const answer = await limits.take({ perUser: "ada", perTeam: "team-7" });

if (!answer.ok) console.log(`${answer.limit} is full for ${answer.retryAfterSeconds} seconds`);
```

The request goes ahead only if every limit has room. If one refuses, it counts at none of them, so a busy team doesn't use up what Ada has left.

`answer.limit` names the limit that refused. If several did, it's the one with the longest wait.

Use one call, and not one after the other. Otherwise the first has counted the request already when the second refuses it. For a limit on every request, which stands far away in a middleware, that is fine. The exception is [a shared limit with a line](waiting.md#when-everyone-shares-the-line).

## A short time and a long one

A small number for each second stops someone who floods you. A larger one for each hour stops someone who never pauses:

<!-- ts
import { defineLimits, rate } from "limitwell";
export { answer };
-->
```ts
const limits = defineLimits({
  perSecond: rate(10, { seconds: 1 }),
  perHour: rate(1_000, { hours: 1 }),
});

const answer = await limits.take({ perSecond: "ada", perHour: "ada" });
```

## Different kinds

As soon as `concurrency` or `failures` is among them, use `run` instead of `take`:

<!-- ts
// reports.ts
export declare function makeReport(): Promise<string>;
-->
<!-- ts
import { concurrency, defineLimits, rate } from "limitwell";
import { makeReport } from "./reports.ts";
export { answer };
-->
```ts
const limits = defineLimits({
  reportsPerHour: rate(20, { hours: 1 }),
  openReports: concurrency(2),
});

const answer = await limits.run({ reportsPerHour: "ada", openReports: "ada" }, () => makeReport());
```

## Leave someone out

A limit that you don't name isn't checked. Pass `skip` if you find out only while your app runs, such as for the team of someone who has none:

<!-- ts
import { defineLimits, rate } from "limitwell";
const limits = defineLimits({ perUser: rate(100, { minutes: 1 }), perTeam: rate(1_000, { minutes: 1 }) });
declare const user: { id: string; team?: string };
export { answer };
-->
```ts
import { skip } from "limitwell";

const answer = await limits.take({ perUser: user.id, perTeam: user.team ?? skip });
```
