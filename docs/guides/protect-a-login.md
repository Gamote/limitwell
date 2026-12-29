# Protect a login

Count wrong passwords instead of requests. Someone who guesses runs out of tries, and people who know their password never notice.

<!-- ts
// users.ts
export declare function isRightPassword(account: string, password: string): Promise<boolean>;
-->

```ts
// sign-in.ts
import { addressKey, defineLimits, failures } from "limitwell";
import { isRightPassword } from "./users.ts";

export const limits = defineLimits(
  {
    perPerson: failures(5, { minutes: 15 }),
    perAddress: failures(100, { minutes: 15 }, { overLimit: { waitUpTo: { seconds: 10 } } }),
    perAccount: failures(100, { hours: 1 }),
  },
  { name: "login" }, // keeps these counts apart from your other limits
);

export async function signIn(ip: string, email: string, password: string) {
  const address = addressKey(ip, { ipv6Prefix: 56 });
  const account = email.trim().toLowerCase();

  return limits.run(
    { perPerson: `${address} ${account}`, perAddress: address, perAccount: account },
    () => isRightPassword(account, password),
    { failed: (isRight) => !isRight },
  );
}
```

`run` checks the password only if all three limits have room, and `failed` tells it which results count. [`addressKey`](identify-callers.md#users-and-visitors) turns the address into a caller. With `ipv6Prefix: 56`, the 256 networks that a home can have with IPv6 count as one.

Your function can also return the user, or `null` for a wrong password. `answer.value` is what it returned.

```ts
import { signIn } from "./sign-in.ts";

const answer = await signIn("203.0.113.7", "ada@example.com", "a guess");

if (!answer.ok) console.log("Too many attempts. Try again later");
else console.log(answer.value ? "Welcome" : "Wrong email or password");
```

[Your framework's page](../README.md#frameworks) shows the route that calls `signIn`. If better-auth checks your passwords, [put the limits around its sign-in](protect-sign-ins-with-better-auth.md).

## Why three limits

| Limit        | Stops                                  | Counted by          |
| ------------ | -------------------------------------- | ------------------- |
| `perPerson`  | One computer guessing at one account   | Address and account |
| `perAddress` | One computer trying many accounts      | Address             |
| `perAccount` | Many computers guessing at one account | Account             |

A whole office can share one address, so `perAddress` is large. `perAccount` is large too, because a stranger could use it up on purpose and lock the owner out.

## When many people sign in at once

Limitwell checks up to 100 passwords of one address at a time, and lets 100 more wait for up to 10 seconds. So a whole office can sign in at nine o'clock, even while someone there mistypes.

For more than 200 people at the same moment, let more of them wait: `{ waitUpTo: { seconds: 10 }, maxWaiting: { perCaller: 500 } }`.

If you also limit every request, that limit comes first. Give it [a number that fits an office](identify-callers.md#users-and-visitors).

## When someone is locked out

They can try again when their first wrong password is 15 minutes old. After they have reset their password by email, let them in at once with [`letBackIn`](let-someone-back-in.md#in-your-login). If a whole office is locked out, reset `perAddress` too.

## With several servers

Someone who guesses at two servers gets twice the tries, unless both count in one store. Give the login [the same store as your other limits](../stores/redis.md#several-sets-of-limits), beside its name:

<!-- ts
import { defineLimits, failures, type Store } from "limitwell";
declare const store: Store;
export { limits };
-->
```ts
const limits = defineLimits(
  { perPerson: failures(5, { minutes: 15 }) /* and the others */ },
  { name: "login", store },
);
```

## Before you ship

- Sign in with a wrong password six times, and then with the right one. The sixth and the last have to be refused. If they aren't, `failed` doesn't fit what your function returns.
- Behind a proxy or a CDN, make sure that you get [the visitor's real address](identify-callers.md#ip-addresses). Otherwise everyone shares one count.
- Refuse a form without an email or a password before you call `signIn`. Otherwise it counts as a wrong password.
- Give the same answer for a wrong password and for an unknown account. Hash the password in both cases, so that both take the same time.

## Go further

- [Recognize a known browser](recognize-a-browser.md), so that nobody can lock an owner out
- [Block for longer](../limits/blocks.md) when someone keeps guessing
- [See who was refused](watch-your-limits.md#who-was-refused), and tell an attack from an office
