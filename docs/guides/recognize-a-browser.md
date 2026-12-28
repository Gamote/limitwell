# Recognize a known browser

A stranger who keeps guessing can lock the owner of an account out of [your login](protect-a-login.md). So remember every browser that has signed in before, and give it a limit of its own.

[OWASP](https://community.owasp.org/Slow_Down_Online_Guessing_Attacks_with_Device_Cookies) calls this device cookies.

## Make a cookie that nobody can forge

Sign a random ID together with the account:

```ts
// browsers.ts
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const secret = process.env.BROWSER_SECRET;
if (!secret) throw new Error("Set BROWSER_SECRET to a long random text");

/** The value of the cookie for a browser that has signed in to this account. */
export function rememberBrowser(account: string) {
  const id = randomUUID();
  return `${id}.${sign(id, account)}`;
}

/** The ID of this browser, if it has signed in to this account before. */
export function knownBrowser(cookie: string, account: string) {
  const [id = "", signature = ""] = cookie.split(".");
  const given = Buffer.from(signature);
  const right = Buffer.from(sign(id, account));
  return given.length === right.length && timingSafeEqual(given, right) ? id : undefined;
}

function sign(id: string, account: string) {
  return createHmac("sha256", `${secret}`)
    .update(JSON.stringify([id, account]))
    .digest("base64url");
}
```

All your servers need the same `BROWSER_SECRET`. The cookie is good for one account only, so it helps nobody who guesses at another.

## Count known browsers apart

Add `perBrowser: failures(10, { hours: 1 })` to the limits of your login. A known browser counts there, and skips the three others:

<!-- ts
// users.ts
export declare function isRightPassword(account: string, password: string): Promise<boolean>;
-->
<!-- ts
import { defineLimits, failures } from "limitwell";
import { isRightPassword } from "./users.ts";
const limits = defineLimits(
  {
    perPerson: failures(5, { minutes: 15 }),
    perAddress: failures(100, { minutes: 15 }, { overLimit: { waitUpTo: { seconds: 10 } } }),
    perAccount: failures(100, { hours: 1 }),
    perBrowser: failures(10, { hours: 1 }),
  },
  { name: "login" },
);
-->
```ts
import { addressKey, skip } from "limitwell";
import { knownBrowser } from "./browsers.ts";

export async function signIn(ip: string, email: string, password: string, cookie = "") {
  const address = addressKey(ip, { ipv6Prefix: 56 });
  const account = email.trim().toLowerCase();
  const browser = knownBrowser(cookie, account);

  return limits.run(
    {
      perPerson: browser ? skip : `${address} ${account}`,
      perAddress: browser ? skip : address,
      perAccount: browser ? skip : account,
      perBrowser: browser ?? skip,
    },
    () => isRightPassword(account, password),
    { failed: (isRight) => !isRight },
  );
}
```

`perBrowser` stops a thief who has stolen the cookie, after ten wrong passwords in an hour. The owner can still sign in with another browser.

## Send the cookie

Pass the cookie of the request to `signIn` as `cookie`. After a right password, send `rememberBrowser(account)` as the new cookie, with these settings:

| Setting    | Value      | Why                                         |
| ---------- | ---------- | ------------------------------------------- |
| `HttpOnly` |            | Scripts on your page can't read it          |
| `Secure`   |            | It's sent only over HTTPS                   |
| `SameSite` | `Strict`   | Other websites can't make a browser send it |
| `Path`     | `/login`   | Only your login gets it                     |
| `Max-Age`  | `31536000` | It lasts for a year, counted in seconds     |

Use the same `account` as in `signIn`, in lower case and without spaces.
