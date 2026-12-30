# Limit slow work

A few exports at once can keep a server busy. A rate doesn't help, because ten exports in a minute can all run together. `concurrency` limits how many run at the same time:

<!-- ts
// exports.ts
export declare function makeExport(signal?: AbortSignal): Promise<string>;
-->

```ts
import { concurrency, defineLimits } from "limitwell";
import { makeExport } from "./exports.ts";

const limits = defineLimits({
  exports: concurrency(2),
});

const answer = await limits.run({ exports: "ada" }, () => makeExport());

if (answer.ok) console.log(answer.value);
else console.log("Your last two exports are still running");
```

`run` does the work if there is room, and gives the place back when it ends, also when it throws.

Nobody knows when running work will end, so a refusal has no `retryAfterSeconds`. Tell your callers what is in the way instead.

## Wait for a place

A short wait is often better than a refusal. Here a third export waits up to 10 seconds for one of the two to end:

<!-- ts
import { concurrency, defineLimits } from "limitwell";
export { limits };
-->
```ts
const limits = defineLimits({
  exports: concurrency(2, { overLimit: { waitUpTo: { seconds: 10 } } }),
});
```

## Stop when the caller leaves

An export keeps running, and keeps its place, when its user closes the page. So nobody gets a third one by reloading. To end it early, connect two signals:

<!-- ts
import { concurrency, defineLimits } from "limitwell";
import { makeExport } from "./exports.ts";
const limits = defineLimits({ exports: concurrency(2) });
declare const request: Request;
export { answer };
-->
```ts
const answer = await limits.run(
  { exports: "ada" },
  (held) => makeExport(held.signal), // stops the work
  { signal: request.signal }, // says that the caller has left
);
```

`run` gives your function a `held` with a signal. Pass that to whatever does the work. The other signal comes from your framework, which often has one on the request.

Stopped work throws an error, and `run` throws it too. Catch it when `request.signal.aborted` is `true`, since someone who leaves isn't an error.

## Work that ends somewhere else

A stream goes on after your function has returned. [`pipeline`](https://nodejs.org/api/stream.html#streampipelinesource-transforms-destination-options) gives `run` a promise that ends with the stream:

<!-- ts
import type { ServerResponse } from "node:http";
import { concurrency, defineLimits } from "limitwell";
const limits = defineLimits({ exports: concurrency(2) });
declare const response: ServerResponse;
declare function readRows(): AsyncIterable<string>;
-->
```ts
import { pipeline } from "node:stream/promises";

const answer = await limits.run({ exports: "ada" }, () => pipeline(readRows(), response));

if (!answer.ok) response.writeHead(429).end("Your last two exports are still running");
```

When the caller leaves, `pipeline` stops `readRows`. The place is free once that has really stopped. Then `run` throws, as above.

If no promise tells you the end, take the place with [`hold`](../reference/calls.md#limitshold), and call `end()` when the work has ended. The end of the response is too early: the caller can leave while the work goes on.

## Work that takes hours

After 15 minutes, Limitwell stops the work through its signal and gives the place back, in case the end was missed. If yours takes longer, say so for all your limits together:

<!-- ts
import { concurrency, defineLimits } from "limitwell";
export { limits };
-->
```ts
const limits = defineLimits({ videos: concurrency(1) }, { longestWork: { hours: 3 } });
```

If you collect metrics, [give them longer ranges](../reference/metrics.md#buckets) as well.

Work that doesn't listen to the signal goes on, but no longer counts. When a whole server dies, its places are free again within 30 seconds.

## Share a database fairly

One customer who sends fifty requests at once can take every connection to your database. Limit how many of them run:

<!-- ts
import { concurrency, defineLimits } from "limitwell";
export { limits };
-->
```ts
const limits = defineLimits({
  openRequests: concurrency(10, {
    overLimit: { waitUpTo: { seconds: 5 }, maxWaiting: { perCaller: 60 } },
  }),
});
```

Start with a third of your connections. `maxWaiting` lets 60 more requests of the same customer wait.

## Go further

- [Let requests wait](waiting.md) explains the line, and how long it can get
- [A store that they share](../stores/README.md) makes the number hold for all your servers together
- [See all options](../reference/calls.md#limitsrun) for work that you run
