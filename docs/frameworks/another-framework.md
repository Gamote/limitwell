# Another framework

Limitwell works in every program that runs on Node: in any framework, in a worker, or in a script.

```sh
pnpm add limitwell
```

Check the limit before the work begins, and stop if there is no room:

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
});

export async function handle(user: { id: string }) {
  const answer = await limits.take({ perUser: user.id });
  if (!answer.ok) return { status: 429, headers: { "Retry-After": answer.retryAfterSeconds ?? 1 } };

  return { status: 200, body: "hello" };
}
```

If your framework has middleware or hooks, check it there. Then a route that you add later is limited too.

Three things are different in every framework:

- Where you find the address of a visitor, and [how to get the right one](../guides/identify-callers.md#ip-addresses) behind a proxy
- Which signal says that a caller has left, so that you can [stop their work](../limits/concurrency.md#stop-when-the-caller-leaves)
- When a handler has ended. If it streams, take a place [with `hold`](../limits/concurrency.md#work-that-ends-somewhere-else)

## A worker

Call `run` around each job. Here every customer gets two jobs at a time:

<!-- ts
// jobs.ts
export interface Job {
  id: string;
  customer: string;
}
export declare function convertVideo(job: Job, signal: AbortSignal): Promise<void>;
export declare function putBack(job: Job): Promise<void>;
-->

```ts
import { concurrency, defineLimits } from "limitwell";
import { convertVideo, type Job, putBack } from "./jobs.ts";

const limits = defineLimits({ jobs: concurrency(2) }, { longestWork: { hours: 1 } });

export async function work(job: Job) {
  const answer = await limits.run({ jobs: job.customer }, (held) => convertVideo(job, held.signal));
  if (!answer.ok) await putBack(job); // try it again later
}
```

If the job fails, `run` gives the place back and throws the same error.

`longestWork` is 15 minutes unless you change it. A job that takes longer is told to stop by its signal, and loses its place.

With BullMQ, [the guide on jobs](../guides/limit-the-jobs-of-each-customer.md) shows how a job goes back, and when it should return.

## Go further

- [Work through a list](../limits/waiting.md#work-through-a-list) in a script
- [Call another API](../guides/call-another-api.md) without going over its limit
- [Node](node.md) has a login, slow work and a proxy without any framework
