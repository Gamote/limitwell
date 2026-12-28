# @limitwell/metrics-prometheus

Metrics for [Limitwell](https://github.com/Gamote/limitwell#readme) in [Prometheus](https://prometheus.io).

```sh
pnpm add limitwell @limitwell/metrics-prometheus @prometheus-io/client
```

```ts
import { prometheus } from "@limitwell/metrics-prometheus";
import { Registry } from "@prometheus-io/client";
import { defineLimits, rate } from "limitwell";

const registry = new Registry();

const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { observe: [prometheus(registry)] },
);

const answer = await limits.take({ perUser: "ada" });
console.log(answer.ok, await registry.metrics());
```

[Watch your limits](https://github.com/Gamote/limitwell/blob/main/docs/guides/watch-your-limits.md) says which metrics deserve an alert, and [the reference](https://github.com/Gamote/limitwell/blob/main/docs/reference/metrics.md) lists all of them.
