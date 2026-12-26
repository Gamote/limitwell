import { Counter } from "@prometheus-io/client";

/**
 * A counter of the client that gets its numbers when somebody reads it. Its `inc()` puts a key together from all labels
 * each time, while `count()` only looks up numbers.
 */
export function createCounter(name: string, help: string, last: string) {
  /** What the client hasn't got yet, by last label, limiter and limit. In this order there are the fewest maps. */
  const counted = new Map<string, Map<string, Map<string | undefined, number>>>();
  const handOver = (): void => {
    for (const [value, byLimiter] of counted)
      for (const [limiter, byLimit] of byLimiter)
        for (const [limit, times] of byLimit)
          metric.inc({ limiter, ...(limit === undefined ? {} : { limit }), [last]: value }, times);
    counted.clear();
  };
  const metric = new Counter<string>({
    name,
    help,
    labelNames: ["limiter", "limit", last],
    registers: [],
    collect: handOver,
  });
  // An app that empties the counter, or takes a line out of it, means also what nobody has read yet.
  const { reset, remove } = metric;
  metric.reset = () => {
    counted.clear();
    reset.call(metric);
  };
  metric.remove = (...labels: unknown[]) => {
    handOver();
    Reflect.apply(remove, metric, labels);
  };
  /** Without a `limit`, the line has no such label. */
  const count = (limiter: string, limit: string | undefined, value: string): void => {
    const byLimiter = counted.get(value) ?? put(counted, value, new Map());
    const byLimit = byLimiter.get(limiter) ?? put(byLimiter, limiter, new Map());
    byLimit.set(limit, (byLimit.get(limit) ?? 0) + 1);
  };
  return { metric, count };
}

function put<Key, Value>(map: Map<Key, Value>, key: Key, value: Value): Value {
  map.set(key, value);
  return value;
}
