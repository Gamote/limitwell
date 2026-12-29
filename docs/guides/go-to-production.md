# Go to production

Go through this list once:

1. Choose [a store that your servers share](../stores/README.md) if you have more than one.
2. Get [the visitor's real address](identify-callers.md#ip-addresses) behind a proxy or a CDN.
3. Count people who are signed in [by their ID](identify-callers.md), and not by address.
4. Protect every [login](protect-a-login.md), and everything else that checks a code or a key.
5. Refuse [while the store is away](../stores/README.md#when-the-store-is-away) only where each request costs you money.
6. Set [`longestWork`](../limits/concurrency.md#work-that-takes-hours) if your work can take more than 15 minutes.
7. Read [the log](../reference/notices.md), or let [an alert](watch-your-limits.md) read it for you.
8. Know how to [let someone back in](let-someone-back-in.md) before the first one calls.

Everything else has a default that you can leave alone.

## Leave health checks out

Many platforms ask your app every few seconds whether it's still up. If a limit refuses them, the platform takes your app for broken and restarts it. So leave that route out:

- With the Fastify plugin, write [`protect.none`](../frameworks/fastify.md#one-route) at the route. Without it, a route above the plugin is limited too
- In NestJS, [let its controller through](../frameworks/nestjs.md) in the guard
- In Next.js, leave it out of the [`matcher`](../frameworks/nextjs.md#many-routes-at-once)
- Everywhere else, put the route above your limits

Do the same with webhooks that must never be lost, such as those of a payment provider, and check their signature first.

## Try it once

1. Send more requests than your limit allows, through the proxy. You should be refused.
2. Send one from another network, such as your phone's. You shouldn't be.
3. Send one with a made-up address. [Your app shouldn't believe it](identify-callers.md#try-it-from-outside).
4. Stop your store on a test system. Your app should go on, and your log should say `STORE_DOWN` with the next request.

## Stop without breaking off work

When a new version comes, your platform sends `SIGTERM` to the old one. Answer the open requests first, and then close the limits:

<!-- ts
import { createServer } from "node:http";
import { defineLimits, rate } from "limitwell";
const limits = defineLimits({ perUser: rate(100, { minutes: 1 }) });
const server = createServer();
-->
```ts
process.once("SIGTERM", async () => {
  setTimeout(() => process.exit(1), 20_000).unref(); // in case a request never ends
  setInterval(() => server.closeIdleConnections(), 500).unref(); // browsers keep them open

  await new Promise((resolve) => server.close(resolve));
  await limits.close({ within: { seconds: 10 } });
  process.exit(0);
});
```

Your platform has to wait longer than these 20 seconds before it ends the app by force. [`docker stop`](https://docs.docker.com/reference/cli/docker/container/stop/) waits for less, unless you tell it otherwise.

Keep this order. `limits.close` knows only about the work of `run` and `hold`, and about routes with a limit on slow work. Your server has to wait for all other requests itself. An answer that takes longer than the 20 seconds is broken off, so raise them if your work takes longer.

`server` is Node's own server, which most frameworks return when they begin to listen. [Your framework's page](../README.md#frameworks) says so if it's different.

## Connections that went silent

A phone that loses its network doesn't close its connection, and its upload keeps a place. Let the operating system check such connections every 30 seconds:

<!-- ts
import { createServer } from "node:http";
export { server };
-->
```ts
const server = createServer({ keepAlive: true, keepAliveInitialDelay: 30_000 });
```

## Go further

- [Guarantees](../reference/guarantees.md) says what holds, and what doesn't
- [Change limits in an emergency](change-limits-in-an-emergency.md) without a new release
