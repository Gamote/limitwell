# Guarantees

What you can rely on, and what you can't. [How it works](../how-it-works.md) says why.

## What always holds

This is true for requests at the same moment, and for all your servers together if they share a store:

| Limit         | Never more than                                                            |
| ------------- | -------------------------------------------------------------------------- |
| `rate`        | Its size in any one period, wherever the period begins                     |
| `failures`    | Its size of failures in any one period, however many attempts come at once |
| `concurrency` | Its size at the same moment                                                |
| `quota`       | Its size in its day, week, month or year                                   |

With a [`burst`](settings.md#burst), it's the size plus the burst minus 1 in any one period.

- Limits that you check in one call count a request all, or not at all
- A request that is sent to the store twice, because the connection broke, counts once, if it arrives again within two minutes
- Whoever waits for `retryAfterMs` gets in, unless another request of the same caller is faster
- Running work keeps its place until it ends, or until [`longestWork`](settings.md#definelimits) is over. With a package for your framework, an answer keeps it for as long as more of it is sent, and for up to twice `longestWork` when nobody reads it any more

From a size of 128 on, a request counts a little longer than the period, by up to a 120th of it. For a minute, that is half a second. So if a job sends the whole size at once at the start of each minute, every second batch is refused. [A shorter period](../guides/offer-plans.md#if-you-promise-a-number) lets them all in.

Periods follow the clock of the store, to about two milliseconds. If your servers' clocks differ, nothing changes. Only with Redis and a quota, a server that is off by more than the period of the quota, such as a day, can [count alone](#while-the-store-is-away). Your log then says so.

If the clock of the store itself is set ahead, everything it counts is over earlier by as much, and running work can lose its place for some seconds. If it is set back, callers wait longer, but for one more period at most, or one more block. If that takes the clock into another day, a quota for a day begins again.

## Who gets the next place

When requests wait at a `concurrency` limit, the one that came first gets the next place. If several servers share a Redis, the one that has waited longest is next on all of them, so a busy server can't keep the places for its own line. The order is less exact there, and somebody who came some seconds later can get in first. With Postgres or a store of your own, each server keeps only the order of its own line.

The same holds for a request that needs several places at once: everyone behind it waits, [even if there is room for them](settings.md#overlimit). A request that waits at several limits is in line at one of them at a time.

At a `rate`, and with Postgres or [a store of your own](../stores/another-store.md), each server only knows its own line. A busy server can then take all the room, and a request on another one waits longer, or is refused.

## While the store is away

Your app keeps answering, unless you chose [`StoreDown.REFUSE`](settings.md#whenstoredown). Each time Limitwell needs the store, it waits half a second at most. For `take` that is once. With `failures` or `concurrency` it is twice, before the work and after it, and the second time can take a whole second.

- Each process begins a count of its own. A `rate` and `failures` start at zero, so someone without tries left gets all of them again, in each process. A quota or a block goes on from what the process saw last, if it has seen the caller. A caller who was refused right before stays refused for about a second
- After a few requests without an answer, Limitwell leaves the store alone for some seconds. So an outage doesn't slow every request down
- Once your client is connected again, everything counts in the store again, after about five seconds at most. What the processes counted meanwhile isn't added
- Limitwell looks for the store again when a request comes, and doesn't let that request wait. So after a quiet time, the first one or two can still find the store away
- If the store goes away again soon after, each process goes on with the count that it began

If a replica takes over, the last moments can be missing from the counts, since Redis answers before its replicas know. With Postgres, they can be missing after a crash too, since no request waits for the disk. So a few more requests can get in. The end of work can be missing too: its place then stays taken for up to half a minute, and others wait or are refused meanwhile. An attempt that went well then counts as failed. If the replica has no counts at all, your log says [`STORE_FORGETS`](notices.md#store-forgets).

While a cluster moves your counts key by key, [each server counts alone](../stores/redis-cluster.md#when-you-move-slots).

## When a limit is looser

More can get through than the size says in these cases, and your log tells you:

| What happened                      | How much more                                               | Notice                                              |
| ---------------------------------- | ----------------------------------------------------------- | --------------------------------------------------- |
| The store is away                  | Each process allows the whole size, or its `countInProcess` | [`STORE_DOWN`](notices.md#store-down)               |
| The store lost its data            | Everyone begins at zero once                                | [`STORE_FORGETS`](notices.md#store-forgets)         |
| Work ran longer than `longestWork` | As much as still runs                                       | [`WORK_TOO_LONG`](notices.md#work-too-long)         |
| The end of work couldn't be seen   | As much as still runs                                       | [`WORK_END_NOT_SEEN`](notices.md#work-end-not-seen) |

These you choose yourself:

- `OverLimit.LOG_ONLY` and `override` refuse nobody, and neither does `StoreDown.ALLOW` while the store is away
- If work costs more than its estimate, you learn that when it's done. The caller then waits longer for the next request
- After a `reset`, the caller begins at zero
- When the size of a `rate` or `failures` at least doubles or halves, and sometimes with a smaller change, [the count starts at zero](settings.md#size). While an old and a new version of your app run side by side, each counts for itself then
- When [`begins`](../limits/quota.md#begin-on-a-day-of-each-customer) says another day for a caller, the count of a quota starts at zero

## What is kept about a caller

A store keeps the counts of each caller, and forgets them by itself:

| Limit         | The counts are gone                                                                   |
| ------------- | ------------------------------------------------------------------------------------- |
| `rate`        | One period after the last request, and sooner with a `burst`                          |
| `failures`    | One period after the last failure                                                     |
| `quota`       | An hour after its day, week, month or year has ended                                  |
| `concurrency` | When the work ends, or half a minute after the server that did it died                |
| `block`       | When it has been over for as long as it can last: its `upTo`, or `for` without `upTo` |

Where you can meet the name of a caller:

- With `memory()`, counts are kept under the name that you passed
- With every other store, such as Redis, they are kept under a hash of it, also in your app while the store is away. Whoever can read your [Redis](redis.md#what-is-stored-in-redis) or [Postgres](postgres.md#what-is-stored-in-postgres) can still find out whether a certain name is there
- Your log has it only when something is wrong with it, such as `user:undefined` or an address that can't be read. An error that your own function throws is written as it is
- Metrics never have it
- An [observer](metrics.md#observers) gets it with every decision, and how long you keep it is up to you

To make Limitwell forget someone earlier, call [`limits.reset()`](calls.md#limitsreset). What they used under another plan can stay until its period is over.

## What Limitwell doesn't do

- It doesn't stop a flood that is larger than your server can take. That has to happen in front of your app
- It doesn't slow a download down. You can [count megabytes](../guides/limit-uploads-and-downloads.md#limit-how-much) instead
- It doesn't let important callers go first. Give them a limit of their own
- It doesn't see work that you start and don't wait for. Hold a place for it with [`limits.hold()`](calls.md#limitshold). Work beside the answer [on Fastify](../frameworks/fastify.md#slow-work), or after it [on Express](../frameworks/express.md#slow-work), [on Hono](../frameworks/hono.md#slow-work) and [in Next.js](../frameworks/nextjs.md#slow-work), can lose its place too
- It doesn't notice a deadlock. Work that holds a place, and wants another one at the same limit, can wait for itself, also while places are free
- It isn't made for billing. A store can lose its data, so bill from your own database
