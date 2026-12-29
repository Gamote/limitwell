# Limit the jobs of each customer

One customer orders 5,000 reports, and everyone else waits until they are done. Limit how many jobs of a customer run at the same time, and put the others back into the queue. Here it is with [BullMQ](https://docs.bullmq.io):

```sh
pnpm add limitwell @limitwell/store-redis bullmq ioredis
```

<!-- ts
// reports.ts
export interface Report {
  customer: string;
  month: string;
}
export declare function makeReport(report: Report, signal: AbortSignal): Promise<void>;
-->

```ts
// worker.ts
import { redis } from "@limitwell/store-redis";
import { DelayedError, Worker } from "bullmq";
import { Redis } from "ioredis";
import { concurrency, defineLimits } from "limitwell";
import { makeReport, type Report } from "./reports.ts";

const url = process.env.REDIS_URL ?? "redis://localhost:6379";
const client = new Redis(url, { socketTimeout: 15_000 });
client.on("error", (error) => console.error("Redis:", error.message || "no connection"));

export const limits = defineLimits(
  { jobs: concurrency(2) },
  { store: redis(client, { app: "shop" }), longestWork: { hours: 1 } },
);

export const worker = new Worker<Report>(
  "reports",
  async (job, token) => {
    const answer = await limits.run({ jobs: job.data.customer }, (held) =>
      makeReport(job.data, held.signal),
    );
    if (answer.ok) return answer.value;

    // no room: come back later, and a little later each time
    const longest = Math.min(job.attemptsStarted, 60) * 1_000;
    await job.moveToDelayed(Date.now() + Math.random() * longest, token);
    throw new DelayedError();
  },
  { connection: { url }, concurrency: 20 },
);
worker.on("error", (error) => console.error("BullMQ:", error.message));
```

A customer gets two jobs at a time, however many workers you run. This worker has 20 places, so the other 18 are free for everyone else. Only [while Redis is away](../stores/README.md#when-the-store-is-away), each worker counts alone.

`makeReport` is your own code. Its signal tells it to stop after an hour, as `longestWork` says. Without that setting, it's 15 minutes.

BullMQ's own `concurrency` and `limiter` count the jobs of all customers together. Its paid version, [BullMQ Pro](https://docs.bullmq.io/bullmq-pro/groups), can limit each customer too. Keep its `concurrency` well above your limit. If you leave it out, a worker does one job at a time, whoever it belongs to.

A job that goes back hasn't failed, and doesn't use up one of its `attempts`. Only `maxStartedAttempts` counts it, so leave that out.

Keep `Math.random()`. Without it, all jobs of a customer come back at the same moment. Two of them get in, and once those are done, both places stay empty until the others return.

The longest wait grows by a second each time, up to a minute, so that thousands of jobs don't ask all the time. When only a few are left, a place can stay empty for that long. A smaller number than 60 shortens it. The jobs of one customer don't always run in the order in which they were added.

Don't let jobs wait with `waitUpTo` here. A job that waits inside the worker takes a place from everyone else.

## Limit jobs per minute

Write `rate(100, { minutes: 1 })` in place of `concurrency(2)`. A `rate` knows when it has room again, so add that time where the job goes back:

<!-- ts
import { DelayedError, type Job } from "bullmq";
declare const job: Job;
declare const token: string | undefined;
declare const longest: number;
declare const answer: { retryAfterMs?: number };
-->
```ts
const wait = (answer.retryAfterMs ?? 0) + Math.random() * longest;
await job.moveToDelayed(Date.now() + wait, token);
throw new DelayedError();
```

To limit both, declare both limits and name them in one call. A job that finds no room at one of them counts at neither.

## A number for each plan

Put the plan into the job when you add it, and name it in the call. [Offer plans](offer-plans.md) explains the numbers:

<!-- ts
import type { Job } from "bullmq";
import { concurrency, defineLimits } from "limitwell";
declare const job: Job<{ customer: string; plan: "free" | "paid" }>;
declare function work(): Promise<void>;
export { answer };
const limits = defineLimits({ jobs: concurrency({ free: 1, paid: 5 }) });
-->
```ts
// jobs: concurrency({ free: 1, paid: 5 })
const { customer, plan } = job.data;
const answer = await limits.run({ jobs: { id: customer, plan } }, work);
```

If a plan has none, as with `free: 0`, its jobs would come back forever. Let them fail before they go back:

<!-- ts
import { UnrecoverableError } from "bullmq";
import type { Reason } from "limitwell";
declare const answer: { canRetry: boolean; reason: Reason };
-->
```ts
if (!answer.canRetry) throw new UnrecoverableError(answer.reason);
```

A job that [costs more](../limits/costs.md) than the limit can hold needs this line too.

## Stop a worker

Close the worker first. It takes no new jobs, and waits until the running ones have ended, however long they take:

<!-- ts
import { limits, worker } from "./worker.ts";
-->
```ts
process.once("SIGTERM", async () => {
  await worker.close();
  await limits.close({ within: { seconds: 10 } });
  process.exit(0);
});
```

If a worker is ended before that, or its server dies, [BullMQ starts its jobs again](https://docs.bullmq.io/guide/workers/stalled-jobs). Their places are free within 30 seconds.

## With another queue

This works with every queue that can put a job back: if `ok` is `false`, try the job again later. [A worker without BullMQ](../frameworks/another-framework.md#a-worker) looks nearly the same.

## Go further

- [Call another API](call-another-api.md) from your jobs, without going over its limit
- [Share counts in Redis](../stores/redis.md) has the settings for your Redis. BullMQ needs `noeviction` too
