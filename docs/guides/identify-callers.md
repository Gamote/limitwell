# Identify callers

Every limit counts by a name that you pass. Choose one that callers can't change, or they start from zero whenever they like.

| Your caller                      | Pass                                           |
| -------------------------------- | ---------------------------------------------- |
| A user who is signed in          | `user.id`                                      |
| A team or a customer             | `team.id`, so that all members share one count |
| A program with an API key        | The ID of the key, once you have checked it    |
| A visitor you know nothing about | `addressKey(ip)`, their IP address             |

## Users and visitors

Count by user as soon as you know who it is. Visitors get a larger number, since a whole office can share one address.

```ts
import { addressKey, defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  perVisitor: rate(600, { minutes: 1 }),
});

export function check(user: { id: string } | null, ip: string) {
  return limits.take(user ? { perUser: user.id } : { perVisitor: addressKey(ip) });
}
```

[`addressKey`](../reference/settings.md#addresskey) turns an IP address into a caller. With IPv6 a visitor has countless addresses in their network, and all of them count as one caller. Otherwise someone could use a new one for each request.

A home can have [256 such networks or more](https://www.ripe.net/publications/docs/ripe-690/), and each counts apart. With `{ ipv6Prefix: 56 }` these 256 count as one, as [at a login](protect-a-login.md). The price is that several neighbours count as one too, if their provider gives each of them a smaller network.

Take the ID of a user from your session, and never from a header such as `X-User-Id`. Anyone can write another one there.

## API keys

Check the key before you count by it. Otherwise someone makes up a new key for each request, and every key gets a count of its own.

<!-- ts
// keys.ts
export declare function findKey(sent: string): Promise<{ id: string } | null>;
-->

```ts
import { addressKey, defineLimits, failures, rate } from "limitwell";
import { findKey } from "./keys.ts";

const limits = defineLimits({
  wrongKeys: failures(100, { minutes: 15 }),
  perKey: rate(600, { minutes: 1 }),
});

export async function statusFor(ip: string, sent: string) {
  const address = addressKey(ip, { ipv6Prefix: 56 });
  const check = await limits.run({ wrongKeys: address }, () => findKey(sent), {
    failed: (key) => !key,
  });
  if (!check.ok) return 429;
  if (!check.value) return 401;

  const answer = await limits.take({ perKey: check.value.id });
  return answer.ok ? 200 : 429;
}
```

Count by the ID and not by the key, so that no secret ends up in your log.

Keep the number of `wrongKeys` high. After that many wrong keys, the right ones of that address are refused too, and Limitwell checks [no more of them at once](../limits/failures.md#many-attempts-at-once) than that.

## IP addresses

Behind a proxy, every connection comes from the proxy, which passes the visitor's address on in a header. [Your framework](../README.md#frameworks) reads it once you say which proxy to trust:

| You trust      | What happens                                          |
| -------------- | ----------------------------------------------------- |
| No proxy       | All visitors share one count, and soon nobody gets in |
| Your own proxy | Every visitor has their own count                     |
| Everyone       | Visitors can make up an address and have no limit     |

If the proxy runs on the same machine as your app, trust `"loopback"`. Fastify, Express and NestJS know this word, and it covers both `127.0.0.1` and `::1`.

The proxy has to set the header itself. nginx passes on whatever a visitor sends, [unless you add this line](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header):

```nginx
proxy_set_header X-Forwarded-For $remote_addr;
```

If you have `$proxy_add_x_forwarded_for` there, you can keep it. It writes the real address behind the made-up one, and a framework that trusts only your proxy takes the real one.

### Try it from outside

Add a route for a moment that answers with the address that you count, such as `request.ip`. Then send a made-up one through your proxy:

```sh
curl -H "X-Forwarded-For: 1.2.3.4" https://your-app.example.com/my-address
```

You should see your own address. If you see `1.2.3.4`, visitors can choose theirs. If you see the address of your proxy, your framework doesn't trust it yet.

### Behind a CDN or several proxies

A CDN has many addresses, and they change. [Hopwalk](https://www.npmjs.com/package/hopwalk), a package by the author of Limitwell, knows them and finds the visitor:

```sh
pnpm add hopwalk @hopwalk/adapter-node @hopwalk/proxy-cloudflare @hopwalk/ranges-cloudflare
```

```js
import { nodeInput } from "@hopwalk/adapter-node";
import { cloudflare } from "@hopwalk/proxy-cloudflare";
import { cloudflareRanges } from "@hopwalk/ranges-cloudflare";
import { Assurance, Hopwalk } from "hopwalk";

const hopwalk = new Hopwalk({
  proxies: [cloudflare({ trust: cloudflareRanges })],
  minimumAssurance: Assurance.WEAK, // enough to count requests, see below
});

export function visitorKey(request) {
  return hopwalk.resolve(nodeInput(request)).rateLimitKey();
}
```

Pass `visitorKey(request)` in place of `addressKey(ip)`. It reads Node's own request, and [Hopwalk's pages](https://github.com/Gamote/hopwalk/blob/main/docs/README.md) cover other frameworks and CDNs.

`WEAK` means that another customer of Cloudflare could send you a made-up address. Before you count wrong passwords this way, [make the address strong](https://github.com/Gamote/hopwalk/blob/main/docs/setups/cloudflare.md#make-cloudflares-address-strong).

## Someone named in the request

To limit how many emails one inbox gets, count by the inbox:

<!-- ts
import { defineLimits, rate } from "limitwell";
declare const email: string;
declare const user: { id: string };
export { answer };
-->
```ts
const limits = defineLimits({
  perInbox: rate(3, { hours: 1 }),
  perSender: rate(20, { hours: 1 }),
});

const answer = await limits.take({ perInbox: email.trim().toLowerCase(), perSender: user.id });
```

Write the name the same way each time, or `Ada@example.com` and `ada@example.com` count as two inboxes.

The second limit stops a sender who picks a new inbox for each email.

## Everyone, or nobody

`everyone` gives all callers one shared count, for example to cap what text messages cost you. `skip` leaves a caller out.

<!-- ts
import { defineLimits, everyone, rate, skip } from "limitwell";
declare const limits: ReturnType<typeof make>;
declare const user: { id: string; isAdmin: boolean };
const make = () => defineLimits({ textMessages: rate(1, { days: 1 }), perUser: rate(1, { days: 1 }) });
export { answer };
-->
```ts
const answer = await limits.take({
  textMessages: everyone,
  perUser: user.isAdmin ? skip : user.id,
});
```

If a caller is `undefined` or empty, the request counts under one name for all of these, so nobody slips through. Your log then says [`CALLER_MISSING`](../reference/notices.md#caller-missing).

## Go further

- [Offer plans](offer-plans.md) with a number for each
- [Protect a login](protect-a-login.md), where you count by person, address and account
