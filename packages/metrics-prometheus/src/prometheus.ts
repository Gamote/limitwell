import { Counter, Gauge, Histogram, type Metric, type Registry } from "@prometheus-io/client";
import { type LimitActivity, LimitError, NoticeCode, type Observer, Outcome } from "limitwell";
import { type Buckets, checkSameBuckets, type PrometheusOptions, readBuckets } from "./buckets.js";
import { createCounter } from "./counter.js";

interface Metrics {
  readonly buckets: Buckets;
  readonly observer: Observer;
  readonly all: readonly Metric<string>[];
}

const known = new WeakMap<Registry, Metrics>();

/**
 * Metrics for Prometheus, for any number of limiters: `defineLimits(map, { observe: [prometheus(registry)] })`. Asking
 * twice for the same registry gives the same observer, and needs the same `buckets`. No label ever holds a caller.
 *
 * | Name | Labels | What it counts or measures |
 * | --- | --- | --- |
 * | `limitwell_decisions_total` | `limiter`, `limit`, `outcome` | one for each limit that a request had to pass |
 * | `limitwell_refused_total` | `limiter`, `limit`, `reason` | one for each limit that had no room. Without `limit` when none refused: the caller left, or the process is closing |
 * | `limitwell_waited_seconds` | `limiter` | histogram, of requests that waited |
 * | `limitwell_store_seconds` | `limiter` | histogram, the time in the store for one request. Nothing for `memory()` |
 * | `limitwell_held_seconds` | `limiter` | histogram, how long work ran that held a place |
 * | `limitwell_open` | `limiter`, `limit` | gauge, the work that holds a place now, in this process |
 * | `limitwell_waiting` | `limiter`, `limit` | gauge, the requests that wait for room now, in this process |
 * | `limitwell_notices_total` | `limiter`, `code` | one for each notice, which a person should know of |
 */
export function prometheus(registry: Registry, options?: PrometheusOptions): Observer {
  if (typeof registry?.registerMetric !== "function")
    throw new LimitError(
      "prometheus() needs the registry of your metrics: prometheus(registry), after `const registry = new Registry()` of @prometheus-io/client",
    );
  const buckets = readBuckets(options);
  const metrics = known.get(registry) ?? createMetrics(buckets);
  checkSameBuckets(metrics.buckets, buckets);
  known.set(registry, metrics);
  // Each time, since the app may have cleared its registry. Only what is missing there: for a page in the format of
  // OpenMetrics the client renames its counters, and a registry takes the same counter once more under its new name.
  const registered: readonly unknown[] = registry.getMetricsAsArray();
  for (const metric of metrics.all)
    if (!registered.includes(metric)) registry.registerMetric(metric);
  return metrics.observer;
}

function createMetrics(buckets: Buckets): Metrics {
  const registers: Registry[] = [];
  const histogram = (name: string, help: string, ends: readonly number[]) =>
    new Histogram({ name, help, labelNames: ["limiter"], buckets: [...ends], registers });
  const decisions = createCounter(
    "limitwell_decisions_total",
    "What each limit did with a request that had to pass it",
    "outcome",
  );
  const refused = createCounter(
    "limitwell_refused_total",
    "Refused requests, once for each limit that had no room",
    "reason",
  );
  const waited = histogram(
    "limitwell_waited_seconds",
    "How long requests waited that had to wait",
    buckets.waited,
  );
  const store = histogram(
    "limitwell_store_seconds",
    "Time in the store for one request",
    buckets.store,
  );
  const held = histogram(
    "limitwell_held_seconds",
    "How long work ran that was let in",
    buckets.held,
  );
  const notices = new Counter({
    name: "limitwell_notices_total",
    help: "Things that a person should know, by their code",
    labelNames: ["limiter", "code"],
    registers,
  });

  const limiters: { readonly limiter: string; readonly now: () => readonly LimitActivity[] }[] = [];
  /** Reads what is going on when somebody asks for the metrics. Limiters of the same name add up. */
  const gauge = (name: string, help: string, read: (activity: LimitActivity) => number) =>
    new Gauge({
      name,
      help,
      labelNames: ["limiter", "limit"],
      registers,
      collect() {
        this.reset();
        for (const { limiter, now } of limiters)
          for (const activity of now())
            this.inc({ limiter, limit: activity.limit }, read(activity));
      },
    });
  const open = gauge("limitwell_open", "Work that holds a place now", (activity) => activity.open);
  const waiting = gauge(
    "limitwell_waiting",
    "Requests that wait for room now",
    (activity) => activity.waiting,
  );

  const observer: Observer = {
    start(limiter, now) {
      limiters.push({ limiter, now });
      // Prometheus sees no increase in a line that begins above 0, so an alert would miss what came before its first look.
      for (const code of Object.values(NoticeCode)) notices.inc({ limiter, code }, 0);
      for (const { limit } of now())
        for (const outcome of Object.values(Outcome))
          decisions.metric.inc({ limiter, limit, outcome }, 0);
    },
    decision({ limiter, ok, reason, limits, waitedMs, storeMs }) {
      for (const { name: limit, outcome } of limits) decisions.count(limiter, limit, outcome);
      if (!ok && reason !== undefined) {
        const full = limits.filter(({ outcome }) => outcome === Outcome.REFUSED);
        for (const { name: limit } of full) refused.count(limiter, limit, reason);
        if (full.length === 0) refused.count(limiter, undefined, reason);
      }
      if (waitedMs > 0) waited.observe({ limiter }, waitedMs / 1000);
      // Nobody waited for it when the answer was known already, comes from `memory()`, or the store is away.
      if (storeMs > 0) store.observe({ limiter }, storeMs / 1000);
    },
    ended({ limiter, heldMs }) {
      held.observe({ limiter }, heldMs / 1000);
    },
    notice({ limiter, code }) {
      notices.inc({ limiter, code });
    },
  };
  return {
    buckets,
    observer,
    all: [decisions.metric, refused.metric, waited, store, held, open, waiting, notices],
  };
}
