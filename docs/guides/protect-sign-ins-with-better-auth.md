# Protect sign-ins with better-auth

[better-auth](https://www.better-auth.com) limits [how many requests one address sends](https://www.better-auth.com/docs/concepts/rate-limit). That doesn't stop someone who guesses from many computers. So count the wrong passwords too, with the three limits of [Protect a login](protect-a-login.md#why-three-limits).

## Count wrong passwords

Put a function of your own in front of `auth.handler`. You need better-auth 1.7 or newer:

<!-- ts
// auth.ts
import { betterAuth } from "better-auth";
export const auth = betterAuth({ emailAndPassword: { enabled: true } });
-->

```ts
// auth-limits.ts
import { getIP } from "better-auth/api";
import { addressKey, defineLimits, failures } from "limitwell";
import { auth } from "./auth.ts";

export const limits = defineLimits(
  {
    perPerson: failures(5, { minutes: 15 }),
    perAddress: failures(100, { minutes: 15 }, { overLimit: { waitUpTo: { seconds: 10 } } }),
    perAccount: failures(100, { hours: 1 }),
  },
  { name: "login" }, // keeps these counts apart from your other limits
);

/** Use it wherever you used `auth.handler`. */
export async function handler(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (!/\/sign-in\/email\/?$/.test(pathname)) return auth.handler(request);

  // better-auth takes HTML forms too, which this code can't read, so it refuses them
  const isJson = /^application\/json/i.test(request.headers.get("content-type") ?? "");
  const copy = request.clone();
  const body: unknown = isJson ? await copy.json().catch(() => null) : null;
  const email = (body as { email?: unknown } | null)?.email;
  if (typeof email !== "string")
    return Response.json({ message: "Send an email and a password as JSON" }, { status: 400 });

  return limitSignIn(request.headers, email, () => auth.handler(request));
}

export async function limitSignIn(
  headers: Headers,
  email: string,
  signIn: () => Promise<Response>,
): Promise<Response> {
  const answer = await limits.run(callers(headers, email), signIn, {
    failed: (response) => response?.status === 401,
  });
  if (answer.ok) return answer.value;

  return Response.json(
    { message: "Too many attempts. Try again later" },
    { status: 429, headers: { "X-Retry-After": `${answer.retryAfterSeconds ?? 60}` } },
  );
}

export function callers(headers: Headers, email: string) {
  const address = addressKey(getIP(headers, auth.options) ?? "", { ipv6Prefix: 56 });
  const account = email.trim().toLowerCase();
  return { perPerson: `${address} ${account}`, perAddress: address, perAccount: account };
}
```

better-auth answers a wrong password and an unknown email with 401, and `failed` counts only that. The refusal looks like better-auth's own, so its client gives it to you as `error`, with the status 429.

The client sends JSON. An HTML form that posts straight to this path is refused.

## Connect it

Give your framework `handler` instead of `auth`:

| Your app  | Write                                                   |
| --------- | ------------------------------------------------------- |
| Fastify   | `await handler(req)`, where you had `auth.handler(req)` |
| Express 5 | `app.all("/api/auth/*splat", toNodeHandler(handler))`   |
| Next.js   | `export const { GET, POST } = toNextJsHandler(handler)` |
| Hono      | `app.all("/api/auth/*", (c) => handler(c.req.raw))`     |
| Node      | `createServer(toNodeHandler(handler))`                  |

Then switch off better-auth's own limit for this path, in your `auth.ts`. In production it lets three sign-ins of one address through in 10 seconds, so in an office the fourth person is refused:

```ts
import { betterAuth } from "better-auth";

export const auth = betterAuth({
  // your database and your other settings
  emailAndPassword: { enabled: true },
  rateLimit: { customRules: { "/sign-in/email": false } },
});
```

Its limits for all other paths stay on.

## Sign in on your server

`handler` doesn't see what you call through `auth.api`, such as in a server action. Give those calls the same limits:

```ts
import { auth } from "./auth.ts";
import { limitSignIn } from "./auth-limits.ts";

export function signIn(headers: Headers, email: string, password: string) {
  return limitSignIn(headers, email, () =>
    auth.api.signInEmail({ body: { email, password }, headers, asResponse: true }),
  );
}
```

`headers` are those of the visitor's request. On Fastify, Express and Node, `fromNodeHeaders(request.headers)` of `better-auth/node` makes them. If your own code writes the visitor's address into a header for better-auth, do that on this route too.

Send the answer on to the browser, since it carries the cookie. It is what better-auth answers, or a 429. In a server action of Next.js, [`nextCookies()`](https://www.better-auth.com/docs/integrations/next#server-action-cookies) sets the cookie.

## After a new password

Someone who has just set a new password should get in at once, even after five wrong ones. Add this to your `auth.ts`:

<!-- ts
import { betterAuth } from "better-auth";
-->
```ts
import { callers, limits } from "./auth-limits.ts";

export const auth = betterAuth({
  emailAndPassword: {
    enabled: true,
    // beside your sendResetPassword
    onPasswordReset: async ({ user }, request) => {
      if (!request) return;
      const { perPerson, perAccount } = callers(request.headers, user.email);
      await limits.reset({ perPerson, perAccount }).catch(console.error);
    },
  },
});
```

`catch` is for a store that is away. Without it, better-auth would answer with an error although the new password is set.

If your server calls `auth.api.resetPassword`, add `request` and `asResponse: false` to the call. Without the request there is no address here, and nothing is reset. Without `asResponse: false`, a wrong token no longer throws an error.

The two files now import each other. That works, since neither uses the other while it loads.

## Usernames and phone numbers

better-auth has a path for each of them, and a password can be guessed there too. Let `handler` do the same for these, and add them to `customRules` and to the reset:

| Path                    | Field         |
| ----------------------- | ------------- |
| `/sign-in/username`     | `username`    |
| `/sign-in/phone-number` | `phoneNumber` |

The email and the username of one person count apart. So someone who knows both gets twice as many tries.

## Before you ship

- [Tell better-auth how to find the visitor's address](https://www.better-auth.com/docs/concepts/rate-limit#connecting-ip-address). Otherwise a guesser can make up a new one for each try, or everyone shares one.
- With several servers, [keep the counts in Redis or Postgres](../stores/README.md), so that they count together. The store goes beside the name: `{ name: "login", store }`.
- Then sign in with a wrong password six times, and with the right one. The sixth and the last have to be refused. From another network, the right one has to work.

## Go further

- [Recognize a known browser](recognize-a-browser.md), so that nobody can lock an owner out
- [Let someone back in](let-someone-back-in.md) who asks you for help
- [See who was refused](watch-your-limits.md#who-was-refused), and tell an attack from an office
