# Let someone back in

Someone who did nothing wrong is locked out, and calls you. `reset` forgets what they have used, and ends a [block](../limits/blocks.md) too:

<!-- ts
// limits.ts
import { defineLimits, failures } from "limitwell";
export const limits = defineLimits({ wrongCodes: failures(5, { minutes: 15 }) });
-->

```ts
import { limits } from "./limits.ts";

const hadCount = await limits.reset({ wrongCodes: "ada" });

console.log(hadCount ? "Ada can try again" : "Nothing was counted for Ada");
```

If the answer is `false`, the name is probably wrong. Write it exactly as your limit does: for an IP address, that is `addressKey()` with the same options.

Work that is still running stays counted, so `reset` doesn't exist for [`concurrency`](../limits/concurrency.md).

## In your login

The [login](protect-a-login.md) counts by address and account together, so you need both:

<!-- ts
// sign-in.ts
import { defineLimits, failures } from "limitwell";
export const limits = defineLimits({
  perPerson: failures(5, { minutes: 15 }),
  perAccount: failures(100, { hours: 1 }),
});
-->

```ts
import { addressKey } from "limitwell";
import { limits } from "./sign-in.ts";

export function letBackIn(ip: string, email: string) {
  const address = addressKey(ip, { ipv6Prefix: 56 }); // both as in signIn
  const account = email.trim().toLowerCase();
  return limits.reset({ perPerson: `${address} ${account}`, perAccount: account });
}
```

Call it after someone has set a new password with a link from your email. The request comes from the same person, so you know their address. If they do that on their phone, only the phone gets its tries back.

Someone on the phone seldom knows their address. [Write down who was refused](watch-your-limits.md#who-was-refused), and you can look it up by their email.

If you build a page for your support, protect it like any other login. Whoever can call it can give a guesser new tries.

## From a script

If your servers share [a store](../stores/README.md), any program that imports the same limits can do it:

<!-- ts
import { limits } from "./limits.ts";
-->
```ts
await limits.reset({ wrongCodes: process.argv[2] ?? "" });
process.exit(0);
```

Your servers may refuse the caller for up to a second more, since each remembers a refusal for that long. In memory, only the app itself can forget a count.

## Look first

`inspect` says what someone has left, and counts nothing:

<!-- ts
import { limits } from "./limits.ts";
-->
```ts
const { wrongCodes } = await limits.inspect({ wrongCodes: "ada" });

console.log(`${wrongCodes?.left} of ${wrongCodes?.size} tries left`);
```

While the store is away, `reset` and `inspect` throw a `StoreDownError`.
