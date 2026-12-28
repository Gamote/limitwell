# Node

```sh
pnpm add limitwell
```

Check the limit at the top of the function that handles your requests:

```ts
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perVisitor: rate(100, { minutes: 1 }),
});

async function handle(request: IncomingMessage, response: ServerResponse) {
  const ip = request.socket.remoteAddress ?? "";
  const answer = await limits.take({ perVisitor: addressKey(ip) });
  if (!answer.ok) {
    response.writeHead(429, { "Retry-After": answer.retryAfterSeconds ?? 1 });
    response.end("Too many requests");
    return;
  }

  response.end("hello");
}

const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    if (!response.destroyed) console.error(error); // a caller who leaves isn't an error
    response.statusCode = 500;
    response.end();
  });
});

server.listen(3000);
```

Each address gets 100 requests in any minute. [`addressKey`](../guides/identify-callers.md#users-and-visitors) turns the address into a caller, so that a visitor with many IPv6 addresses counts once.

Keep the `catch`. An error that nobody catches [ends your whole server](https://nodejs.org/api/process.html#event-unhandledrejection).

In the examples below, `defineLimits` goes to the top of the file, once and together with your first limits. What stands below it goes into `handle`, in place of `response.end("hello")` unless the example says otherwise. Limits that you define in there would begin at zero with each request.

## Signed-in users

Find the user first. These lines replace the first `const answer`. Give users a limit of their own, and visitors a larger number, since a whole office can share one address:

<!-- ts
import type { IncomingMessage } from "node:http";
import { addressKey, defineLimits, rate } from "limitwell";
declare function findUser(request: IncomingMessage): Promise<{ id: string } | null>;
declare const request: IncomingMessage;
declare const ip: string;
export { answer };
-->
```ts
const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});

const user = await findUser(request); // your own code
const answer = await limits.take(user ? { perUser: user.id } : { perVisitor: addressKey(ip) });
```

## One route

Check another limit where you handle its path:

<!-- ts
import type { IncomingMessage, ServerResponse } from "node:http";
import { addressKey, defineLimits, rate } from "limitwell";
declare const request: IncomingMessage;
declare const response: ServerResponse;
declare const ip: string;
declare function sendInvite(): Promise<void>;
-->
```ts
const limits = defineLimits({
  invites: rate(20, { hours: 1 }),
});

if (request.method === "POST" && request.url === "/invite") {
  const answer = await limits.take({ invites: addressKey(ip) });
  if (answer.ok) await sendInvite();
  response.writeHead(answer.ok ? 200 : 429).end();
} else {
  response.end("hello");
}
```

## Slow work

`concurrency` limits how much runs at the same time. Wrap the work in `run`, and its place is free again when the work ends. For someone who is signed in, pass their ID, or an office shares the two places:

<!-- ts
import type { IncomingMessage, ServerResponse } from "node:http";
declare const request: IncomingMessage;
declare const response: ServerResponse;
declare const ip: string;
declare function makeExport(signal: AbortSignal): Promise<string>;
-->
```ts
import { finished } from "node:stream";
import { addressKey, concurrency, defineLimits } from "limitwell";

const limits = defineLimits({
  exports: concurrency(2),
});

if (request.url === "/export") {
  const left = new AbortController();
  finished(response, () => left.abort());

  const answer = await limits.run({ exports: addressKey(ip) }, (held) => makeExport(held.signal), {
    signal: left.signal,
  });
  response.writeHead(answer.ok ? 200 : 429);
  response.end(answer.ok ? answer.value : "Your last exports are still running");
} else {
  response.end("hello");
}
```

The two signals stop the work when the caller leaves. Stopped work throws an error, and so does `run`. The `catch` at the top of this page takes care of it.

## A login

Read the form from the body, and call `signIn` from [Protect a login](../guides/protect-a-login.md):

<!-- ts
import type { IncomingMessage, ServerResponse } from "node:http";
declare const response: ServerResponse;
declare const ip: string;
declare const request: IncomingMessage;
declare function readForm(request: IncomingMessage): Promise<URLSearchParams | undefined>;
type Answer = { ok: true; value: boolean } | { ok: false };
declare function signIn(ip: string, email: string, password: string): Promise<Answer>;
-->
```ts
const form = await readForm(request); // your own code, which stops at a size that no form needs
const email = form?.get("email");
const password = form?.get("password");

if (!email || !password) {
  response.writeHead(400).end("Send an email and a password");
} else {
  const answer = await signIn(ip, email, password);
  if (!answer.ok) response.writeHead(429).end("Too many attempts");
  else if (!answer.value) response.writeHead(401).end("Wrong email or password");
  else response.end("Welcome");
}
```

## Behind a proxy

Every connection now comes from the proxy. Read the visitor's address from the header that your proxy adds, and only from there:

```ts
import type { IncomingMessage } from "node:http";

const proxies = ["10.0.0.5"]; // your proxy, or "127.0.0.1" and "::1" on the same machine

export function visitorIp(request: IncomingMessage) {
  // Node can write 10.0.0.5 as ::ffff:10.0.0.5
  const from = request.socket.remoteAddress?.replace("::ffff:", "") ?? "";
  if (!proxies.includes(from)) return from;
  return `${request.headers["x-forwarded-for"] ?? from}`.split(",").at(-1)?.trim() ?? from;
}
```

Behind a CDN or several proxies, the package [hopwalk](../guides/identify-callers.md#behind-a-cdn-or-several-proxies) finds the right address.

## Go further

- [Work that ends somewhere else](../limits/concurrency.md#work-that-ends-somewhere-else), such as a stream
- [Test your limits](../guides/test-your-limits.md)
- [Go to production](../guides/go-to-production.md) with a short checklist
