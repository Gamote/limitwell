# Metrics

What the package for Prometheus counts, and how to write an observer of your own.

## `prometheus()`

```js
prometheus(registry, options?);
```

Counts for Prometheus what your limits do.

```ts
import { prometheus } from "@limitwell/metrics-prometheus";
import { Registry } from "@prometheus-io/client";
import { defineLimits, rate } from "limitwell";

const registry = new Registry();

const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { observe: [prometheus(registry)] },
);
```

| Argument   | Type       | What it is                                                                                                    |
| ---------- | ---------- | ------------------------------------------------------------------------------------------------------------- |
| `registry` | `Registry` | From [`@prometheus-io/client`](https://github.com/prometheus/client_js). Several sets of limits can share one |
| `options`  | object     | See below                                                                                                     |

| Option                | Type   | Default   | What it does                                 |
| --------------------- | ------ | --------- | -------------------------------------------- |
| [`buckets`](#buckets) | object | See below | Sets the ranges that the histograms count in |

Returns an [observer](#observers) for [`defineLimits()`](settings.md#definelimits).

Throws a [`LimitError`](notices.md#mistakes-at-the-start) when a setting can't work, so you find out when your app starts.

See also: [Watch your limits](../guides/watch-your-limits.md) has the endpoint for Prometheus, and three alerts.

### `buckets`

A histogram counts in ranges, which Prometheus calls buckets. By default the last range begins at 15 minutes, because work is stopped then. If yours can take two hours, raise [`longestWork`](settings.md#definelimits), and write ranges that go as far:

<!-- ts
import { prometheus } from "@limitwell/metrics-prometheus";
import { Registry } from "@prometheus-io/client";
const registry = new Registry();
-->
```ts
import { concurrency, defineLimits } from "limitwell";

const limits = defineLimits(
  { files: concurrency(3) },
  {
    longestWork: { hours: 2 },
    observe: [prometheus(registry, { buckets: { held: [60, 900, 3600, 7200] } })],
  },
);
```

Each number is where a range ends, in seconds, above 0 and rising. Whatever takes longer than the last one is counted too. Your list replaces the default of its histogram, and the others keep theirs:

| Option   | Type       | Default                                                                | What it does                                  |
| -------- | ---------- | ---------------------------------------------------------------------- | --------------------------------------------- |
| `waited` | `number[]` | `[0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]`                  | Sets the ranges of `limitwell_waited_seconds` |
| `store`  | `number[]` | `[0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1]` | Sets the ranges of `limitwell_store_seconds`  |
| `held`   | `number[]` | `[0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 60, 300, 900]`                   | Sets the ranges of `limitwell_held_seconds`   |

Use the same ranges in every process of your app. Prometheus can only [add up histograms](https://prometheus.io/docs/practices/histograms/) that have the same ones, so its answers are also wrong for a while after you change them.

A registry has each histogram once. If several sets of limits share one, call `prometheus()` once and pass what it returns to all of them, or write the same `buckets` in every call.

## The metrics

| Metric                      | Kind      | Labels                        | What it says                                                       |
| --------------------------- | --------- | ----------------------------- | ------------------------------------------------------------------ |
| `limitwell_decisions_total` | Counter   | `limiter`, `limit`, `outcome` | What each limit [did with a request](#outcomes)                    |
| `limitwell_refused_total`   | Counter   | `limiter`, `limit`, `reason`  | Refused requests, once for each limit without room                 |
| `limitwell_waited_seconds`  | Histogram | `limiter`                     | How long requests waited, of those that had to                     |
| `limitwell_store_seconds`   | Histogram | `limiter`                     | How long a request spent in the store                              |
| `limitwell_held_seconds`    | Histogram | `limiter`                     | How long work ran that held a place, or that `run` or `hold` began |
| `limitwell_open`            | Gauge     | `limiter`, `limit`            | Work that holds a place now, in this process                       |
| `limitwell_waiting`         | Gauge     | `limiter`, `limit`            | Requests that wait now, in this process                            |
| `limitwell_notices_total`   | Counter   | `limiter`, `code`             | [Notices](notices.md), also those that the log left out            |

`limiter` is the `name` from [`defineLimits()`](settings.md#definelimits). No label ever holds a caller.

A request that passes three limits counts at each of them. So don't add up all limits to count your requests.

For alerts, use `limitwell_decisions_total`. It begins at 0 for each outcome, while `limitwell_refused_total` has no line before the first refusal of its kind. A refusal has no `limit` there if the caller left, or your app is closing.

`memory()` answers at once, so `limitwell_store_seconds` has nothing to show for it. While your store is away, it has only the few requests that still asked it.

A request to your web framework that only meets rates and quotas holds no place, so `limitwell_held_seconds` leaves it out. How long those take is a question for your own metrics.

## Outcomes

| Outcome                 | What the limit did                                      |
| ----------------------- | ------------------------------------------------------- |
| `Outcome.PASSED`        | It had room, even if another limit refused the request  |
| `Outcome.WAITED`        | The request passed after a wait                         |
| `Outcome.REFUSED`       | It had no room, or refuses while the store is away      |
| `Outcome.WOULD_REFUSE`  | It had no room, but it only reports                     |
| `Outcome.SKIPPED`       | It wasn't for this caller, or limits are switched off   |
| `Outcome.WITHOUT_STORE` | The store was away, and this limit let the request pass |

## Observers

An observer is an object of yours, with functions that Limitwell calls. Pass a list of them as `observe`. This one writes down slow work:

```ts
import { concurrency, defineLimits, type Observer } from "limitwell";

const slowWork: Observer = {
  ended({ limits, heldMs }) {
    if (heldMs > 1_000) console.log(`${limits.join(", ")}: ${Math.round(heldMs)} ms`);
  },
};

const limits = defineLimits({ exports: concurrency(2) }, { observe: [slowWork] });
```

It has one or more of these functions:

| Function   | When it's called                                                     | What it gets                                                                         |
| ---------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `decision` | Once for each request, before your app gets the answer               | A [decision](#a-decision)                                                            |
| `notice`   | For every notice, also for those that the log leaves out             | A [notice](notices.md#a-notice)                                                      |
| `ended`    | When work has ended that held a place, or that `run` or `hold` began | `limiter`, the names of its `limits`, and `heldMs`                                   |
| `start`    | Once, at the beginning                                               | The name of the set of limits, and a function that says what is open and waiting now |

The request waits while your function runs, so keep it short. If it throws, your log says [`CALLBACK_FAILED`](notices.md#callback-failed), and the request goes on.

### A decision

| Field      | Type              | What it is                                                                                   |
| ---------- | ----------------- | -------------------------------------------------------------------------------------------- |
| `limiter`  | `string`          | The `name` from `defineLimits()`                                                             |
| `ok`       | `boolean`         | Whether the request can go ahead. `true` also when a limit with `LOG_ONLY` had no room       |
| `reason`   | `Reason`          | [Why not](calls.md#reasons), if it can't                                                     |
| `limits`   | `LimitDecision[]` | [What each limit did](#what-each-limit-did)                                                  |
| `waitedMs` | `number`          | How long the request waited                                                                  |
| `storeMs`  | `number`          | How long it spent in the store. 0 with `memory()`, and when the store was away and not asked |

### What each limit did

| Field     | Type         | What it is                                               |
| --------- | ------------ | -------------------------------------------------------- |
| `name`    | `string`     | The name of the limit                                    |
| `outcome` | `Outcome`    | [What the limit did](#outcomes)                          |
| `who`     | `unknown`    | The caller, as your app named it                         |
| `cost`    | `number`     | What the request costs                                   |
| `state`   | `LimitState` | [What is left](calls.md#what-is-left), if it was checked |

`who` can be an address, an email or a token, so think before you write it to a log.
