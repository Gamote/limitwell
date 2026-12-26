import { type Duration, LimitError } from "limitwell";
import { describe, readOptions, type Store } from "limitwell/store";
import { isClusterClient, type RedisClient } from "./redis-connection.js";
import { RedisStore } from "./redis-store.js";

/** What `redis()` has to know besides the client. */
export interface RedisOptions {
  /** Your app's name: letters, digits, `.`, `_` and `-`. Two apps in one Redis count apart. */
  app: string;
  /** The longest a request waits for one answer of Redis. Default: half a second. */
  deadline?: Duration | undefined;
}

const APP_NAME = /^[\w.-]{1,64}$/;

/** Keeps the counts in Redis or Valkey, for all processes together. Uses your client and never closes it. */
export function redis(client: RedisClient, options: RedisOptions): Store {
  checkClient(client);
  const { app, deadline } = readOptions(options, ["app", "deadline"], "redis()");
  if (typeof app !== "string" || !APP_NAME.test(app))
    throw new LimitError(
      `The \`app\` of redis() is ${describe(app)}. It becomes a part of every key, so write up to 64 letters, digits, ".", "_" and "-", such as { app: "shop" }`,
    );
  return new RedisStore(client, app, deadline as RedisOptions["deadline"]);
}

function checkClient(client: unknown): void {
  const { call, sendCommand, totalClients } = (client ?? {}) as Readonly<Record<string, unknown>>;
  if (typeof client === "function" || typeof call === "function") return;
  if (typeof sendCommand !== "function")
    throw new LimitError(
      `redis() got ${describe(client)} as its client. Pass a client of ioredis, iovalkey or node-redis, or a function that sends one command`,
    );
  if (totalClients !== undefined)
    throw new LimitError(
      "redis() got a pool of node-redis as its client, and there a later command can arrive before an earlier one. Pass one client of node-redis",
    );
  // That one wants to know more than the command: whether it only reads.
  if (sendCommand.length > 2 && !isClusterClient(client as object))
    throw new LimitError(
      "redis() got a client of node-redis for Sentinel, or for a cluster from before version 5, which sends commands in another way. Pass one client of node-redis, or a function that sends one command",
    );
}
