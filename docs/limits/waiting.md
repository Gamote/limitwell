# Let requests wait

When room comes back soon, let a request wait for it:

```ts
import { concurrency, defineLimits } from "limitwell";

export const limits = defineLimits({
  exports: concurrency(2, { overLimit: { waitUpTo: { seconds: 10 } } }),
});
```

A third export now waits until one of the two has ended, and is refused only after 10 seconds. Whoever came first gets the next place, also when [a large request](../reference/settings.md#overlimit) has to wait for several. If several servers share a Redis, whoever has waited longest is next there too, [though the order is less exact](../reference/guarantees.md#who-gets-the-next-place).

Choose a time that is shorter than the timeout of your load balancer. Otherwise the answer reaches nobody.

## Wait with a rate

At a plain `rate`, room can be a whole minute away. Add a `burst`, and it comes back all the time:

<!-- ts
import { defineLimits, rate } from "limitwell";
export { limits };
-->
```ts
const limits = defineLimits({
  searches: rate(600, { minutes: 1 }, { burst: 10, overLimit: { waitUpTo: { seconds: 5 } } }),
});
```

One request passes every tenth of a second, so about 50 get their turn within 5 seconds. A request that would have to wait for longer is refused at once.

Make the time a little longer than the wait that has to fit into it. At one request a second, `waitUpTo: { seconds: 1 }` refuses the second of two that come at the same moment, and `{ seconds: 1.5 }` lets it wait.

## Work through a list

A script has time. Let it wait for longer than the period, and go through the list one by one. `everyone` is one count that all callers share:

<!-- ts
// mail.ts
export const readers = ["ada@example.com", "bob@example.com"];
export declare function send(reader: string): Promise<void>;
-->

```ts
import { defineLimits, everyone, rate } from "limitwell";
import { readers, send } from "./mail.ts";

const limits = defineLimits({
  emails: rate(5, { seconds: 10 }, { overLimit: { waitUpTo: { minutes: 1 } } }),
});

for (const reader of readers) {
  const answer = await limits.take({ emails: everyone });
  if (answer.ok) await send(reader);
  else console.error(`Not sent to ${reader}`);
}
```

## When everyone shares the line

A line has an end, here after 40 requests. One user who sends a hundred would fill it, and everyone else would be refused. So say how many of one user may wait, and let users take turns:

<!-- ts
// model.ts
export declare function askModel(): Promise<string>;
-->
<!-- ts
import { concurrency, defineLimits, everyone, rate } from "limitwell";
import { askModel } from "./model.ts";
-->
```ts
const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  model: concurrency(20, {
    overLimit: { waitUpTo: { seconds: 15 }, maxWaiting: { perCaller: 3 }, takeTurns: true },
  }),
});

const answer = await limits.run({ perUser: "ada", model: everyone }, () => askModel());

if (answer.ok) console.log(answer.value);
```

At most 3 requests of Ada wait at `model`, because the call names her at `perUser`. Users take turns, one request each, so nobody waits for all that she has sent.

If a request passes a limit for its address and one for its user, [say whose requests you mean](../reference/settings.md#overlimit).

## Go further

- [`overLimit`](../reference/settings.md#overlimit) says how many can wait, and how to change it
- [Call another API](../guides/call-another-api.md) without going over its limit
