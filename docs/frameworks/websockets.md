# WebSockets

A WebSocket stays open, so there are two things to limit: how many connections a caller has, and how many messages they send.

```sh
pnpm add limitwell ws
```

Take a place before the connection opens, and give it back when it closes:

```ts
// server.ts
import { createServer } from "node:http";
import { addressKey, concurrency, defineLimits, rate } from "limitwell";
import { WebSocketServer } from "ws";

export const limits = defineLimits(
  {
    connections: concurrency(20),
    messages: rate(120, { minutes: 1 }, { burst: 20 }),
  },
  { longestWork: { days: 1 } },
);

const server = createServer();
export const sockets = new WebSocketServer({ noServer: true, maxPayload: 100_000 });

server.on("upgrade", async (request, socket, head) => {
  socket.on("error", () => socket.destroy());

  const held = await limits.hold({ connections: addressKey(request.socket.remoteAddress ?? "") });
  if (!held.ok) {
    const refusal = "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n";
    return socket.end(refusal, () => socket.destroy()); // or the visitor could keep it open
  }

  if (socket.destroyed) return held.end(); // the visitor has left meanwhile
  socket.on("close", () => held.end());
  sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws, request));
});

server.listen(3000);
```

Each address can have 20 connections. With `longestWork`, one counts for up to a day, in place of 15 minutes. After that it stays open, and its place is free.

Browsers don't tell the page about the 429, only that the connection failed. So let your page wait a little longer after each attempt.

## Messages

Check each message. All connections of a caller share the count. This is the file that you start:

```ts
// app.ts
import { addressKey } from "limitwell";
import { limits, sockets } from "./server.ts";

sockets.on("connection", (ws, request) => {
  const caller = addressKey(request.socket.remoteAddress ?? "");

  ws.on("error", console.error);
  ws.on("message", async (message) => {
    const answer = await limits.take({ messages: caller });
    if (answer.ok) ws.send(`You said: ${message}`);
    else ws.close(1008, "Too many messages");
  });
});
```

Close the connection rather than sending a warning for each message. Someone who sends without a pause and never reads would fill your memory with warnings.

`maxPayload` limits the size of a single message in bytes.

## Dead connections

A phone that loses its network doesn't close its connection, which then keeps its place. Ping every 30 seconds, and cut off whoever hasn't answered the last one. Add this to `app.ts`:

<!-- ts
import { sockets } from "./server.ts";
-->
```ts
import type { WebSocket } from "ws";

const alive = new WeakSet<WebSocket>();

sockets.on("connection", (ws) => {
  alive.add(ws);
  ws.on("pong", () => alive.add(ws));
});

setInterval(() => {
  for (const ws of sockets.clients) {
    if (!alive.delete(ws)) ws.terminate();
    else ws.ping();
  }
}, 30_000);
```

## Signed-in users

Find the user from the cookie or the token of `request`, before you take a place. Then pass `user.id` for both limits.

## Behind a proxy

Here too, every connection comes from the proxy. Use [`visitorIp`](node.md#behind-a-proxy) in place of `request.socket.remoteAddress`.

## On Fastify

With [`@fastify/websocket`](https://github.com/fastify/fastify-websocket), the [package for Fastify](fastify.md) takes the place and gives it back for you:

<!-- ts
import { fastifyLimiter } from "@limitwell/fastify";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyRequest } from "fastify";
import { addressKey } from "limitwell";
import { limits } from "./server.ts";
const app = Fastify();
-->
```ts
const limiter = fastifyLimiter(limits);
const byAddress = (request: FastifyRequest) => addressKey(request.ip);

await app.register(websocket, { options: { maxPayload: 100_000 } });
await app.register(limiter);

const live = { websocket: true, ...limiter.route({ connections: byAddress }) } as const;
app.get("/live", live, (socket, request) => {
  socket.on("message", async (message) => {
    const answer = await limits.take({ messages: byAddress(request) });
    if (answer.ok) socket.send(`You said: ${message}`);
    else socket.close(1008, "Too many messages");
  });
});
```

## Go further

- [Limit slow work](../limits/concurrency.md) explains how a place is taken and given back
- [Go to production](../guides/go-to-production.md) with a short checklist
