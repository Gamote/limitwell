// Serves the app on Bun or on Deno, with its counts in Redis, and says at which port.
import { redis } from "@limitwell/store-redis";
import type { Context } from "hono";
import { createClient } from "redis";
import { makeApp } from "./app.ts";

type Answer = (request: Request, connection: object) => Response | Promise<Response>;

declare const Bun: {
  serve(options: { port: number; fetch: Answer; websocket: object }): { port: number };
};
declare const Deno: {
  upgradeWebSocket(request: Request): { response: Response };
  serve(options: { port: number; onListen(address: { port: number }): void }, answer: Answer): void;
};

const [, , url = "redis://localhost:6379"] = process.argv;
const client = await createClient({ url }).connect();
const store = redis(client, { app: `runtimes-${process.pid}` });
const say = ({ port }: { port: number }) => console.log(`port ${port}`);

if ("Bun" in globalThis) {
  const readAddress = (c: Context) => c.env.requestIP(c.req.raw)?.address;
  const openSocket = (c: Context) => {
    c.env.upgrade(c.req.raw);
    return new Response(null);
  };
  const app = makeApp({ readAddress, openSocket }, store);
  say(Bun.serve({ port: 0, fetch: app.fetch, websocket: { message() {} } }));
} else {
  const readAddress = (c: Context) => c.env.remoteAddr.hostname;
  const openSocket = (c: Context) => Deno.upgradeWebSocket(c.req.raw).response;
  const app = makeApp({ readAddress, openSocket }, store);
  Deno.serve({ port: 0, onListen: say }, app.fetch);
}
