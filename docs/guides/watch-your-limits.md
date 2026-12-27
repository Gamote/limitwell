# Watch your limits

A limit that nobody watches can refuse good customers for weeks. Metrics show it, and an alert tells you.

## Metrics for Prometheus

```sh
pnpm add @limitwell/metrics-prometheus @prometheus-io/client
```

```ts
import { prometheus } from "@limitwell/metrics-prometheus";
import { Registry } from "@prometheus-io/client";
import { defineLimits, rate } from "limitwell";

export const registry = new Registry();

export const limits = defineLimits(
  { perUser: rate(100, { minutes: 1 }) },
  { observe: [prometheus(registry)] },
);
```

If you have a registry already, pass that one. `prom-client` is the old name of `@prometheus-io/client`, so [update it first](https://github.com/prometheus/client_js/blob/master/CHANGELOG.md).

Then serve the metrics on a port that only your Prometheus can reach:

<!-- ts
import { Registry } from "@prometheus-io/client";
const registry = new Registry();
-->
```ts
import { createServer } from "node:http";

createServer(async (_request, response) => {
  response.setHeader("Content-Type", registry.contentType);
  response.end(await registry.metrics());
}).listen(9464, "127.0.0.1"); // or the address of this server in your private network
```

## Three alerts

More than 5% of the requests at a limit are refused. Set the number after a normal week:

```text
sum by (limit) (rate(limitwell_decisions_total{outcome="REFUSED"}[10m]))
  / sum by (limit) (rate(limitwell_decisions_total[10m])) > 0.05
```

The [store](../stores/README.md) didn't answer. A single slow answer is enough for this one, so set [`for: 5m`](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/#defining-alerting-rules) if you only want to hear of an outage:

```text
sum(increase(limitwell_notices_total{code="STORE_DOWN"}[5m])) > 0
```

Perhaps work never ends, anyone can guess forever, or many people count as one. Odd requests often look like the last of these, so that one has to come more than ten times in an hour:

```text
sum by (code) (increase(limitwell_notices_total{code=~"WORK_TOO_LONG|FAILURE_NOT_LIMITED|FAILURE_NOT_SEEN|CALLER_IS_RAW_IPV6"}[1h])) > 0
  or sum by (code) (increase(limitwell_notices_total{code=~"CALLER_MISSING|PROXY_NOT_TRUSTED"}[1h])) > 10
```

[Metrics](../reference/metrics.md) lists all of them, and [Notices](../reference/notices.md) says what to do about each code.

## Who was refused

Metrics never name a caller. An observer sees every decision, so it can count who was refused, or would be with `LOG_ONLY`:

```ts
import { defineLimits, type Observer, Outcome, rate } from "limitwell";

const refused = new Map<string, number>();

const counter: Observer = {
  decision({ limits }) {
    const outcomes = limits.map((limit) => limit.outcome);
    if (!outcomes.includes(Outcome.REFUSED) && !outcomes.includes(Outcome.WOULD_REFUSE)) return;

    const who = JSON.stringify(limits.map((limit) => [limit.name, limit.who]));
    if (refused.size < 10_000 || refused.has(who)) refused.set(who, (refused.get(who) ?? 0) + 1);
  },
};

setInterval(() => {
  const most = [...refused].sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (most.length > 0) console.log("refused most often:", most);
  refused.clear();
}, 60_000).unref();

export const limits = defineLimits({ perUser: rate(100, { minutes: 1 }) }, { observe: [counter] });
```

Keep the check for 10,000. An attacker chooses what goes into this map, and could fill your memory otherwise.

At a login, the list tells an attack from an office. One address with the accounts of your colleagues is the office. One with hundreds of accounts, most of which don't exist, is an attack.

These are names and addresses of people, so treat the log like any other with personal data.
