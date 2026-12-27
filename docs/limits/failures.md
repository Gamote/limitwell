# Limit failed attempts

Guessing a password or a code takes many attempts, and nearly all of them fail. `failures` counts only those, so people who get it right never use anything up.

<!-- ts
// codes.ts
export declare function isRightCode(user: string, code: string): Promise<boolean>;
-->

```ts
import { defineLimits, failures } from "limitwell";
import { isRightCode } from "./codes.ts";

const limits = defineLimits({
  wrongCodes: failures(5, { minutes: 15 }),
});

const answer = await limits.run({ wrongCodes: "ada" }, () => isRightCode("ada", "123456"), {
  failed: (isRight) => !isRight,
});

if (!answer.ok) console.log(`Try again in ${answer.retryAfterSeconds} seconds`);
else console.log(answer.value ? "Welcome" : "Wrong code");
```

`run` checks the code, and `failed` tells it whether the result counts as a failure. After five wrong codes in 15 minutes Ada is refused, even with the right one.

## When the check breaks

If your database is down and the check throws, nobody knows whether the code was right. `failed` then gets `undefined` as the result, so the attempt counts as wrong.

That is safe against guessing, but an outage can use up the tries of people who did nothing wrong. If an error shouldn't count, write `isRight === false` instead.

## Many attempts at once

Someone may send 200 guesses at the same moment, before the first one has failed. So Limitwell checks no more at once than may still fail, here five, and [the others wait](../how-it-works.md#a-guess-counts-before-its-wrong). As soon as five have failed, all others are refused.

An attempt waits for up to 2 seconds, and no more than 100 of one caller can wait. If many people share one count, such as an office with one address, choose a larger number, and let attempts wait longer:

<!-- ts
import { defineLimits, failures } from "limitwell";
export { limits };
-->
```ts
const limits = defineLimits({
  perAddress: failures(100, { minutes: 15 }, { overLimit: { waitUpTo: { seconds: 10 } } }),
});
```

## Go further

- [Protect a login](../guides/protect-a-login.md) with three of these limits
- [Block for longer](blocks.md) when someone keeps guessing
- [Let someone back in](../guides/let-someone-back-in.md) who asks you for help
