# Block for longer

A limit lets people back in as soon as there is room. For someone who guesses passwords, add a `block` that keeps them out for longer:

```ts
import { defineLimits, failures } from "limitwell";

export const limits = defineLimits({
  wrongPasswords: failures(5, { minutes: 15 }, { block: { for: { hours: 1 } } }),
});
```

The fifth wrong password starts the block. After an hour, the caller has all five tries again.

Attempts during the block don't make it longer, and `retryAfterSeconds` says when it ends.

A `rate` can have a block too, which starts with the first request over the limit. `quota` and `concurrency` can't.

## Longer each time

With `upTo`, every block is twice as long as the one before:

<!-- ts
import { defineLimits, failures } from "limitwell";
export { limits };
-->
```ts
const block = { for: { minutes: 15 }, upTo: { days: 1 } };

const limits = defineLimits({
  wrongPasswords: failures(5, { minutes: 15 }, { block }),
});
```

This one lasts 15 minutes, then 30, then an hour, and never more than a day. A day after the last block has ended, the next one lasts 15 minutes again.

## Who a block hits

A block hits everyone who counts as the same caller:

- By IP address, that can be a whole office
- By account, a stranger can lock the owner out on purpose

So count wrong passwords by address and account together, as [Protect a login](../guides/protect-a-login.md) does. And before you turn on a long block, have a way to [let someone back in](../guides/let-someone-back-in.md).

## Go further

- [`block`](../reference/settings.md#block) lists what it can't be combined with
