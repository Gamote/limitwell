import { Redis } from "ioredis";
import type { OpenStores, TestContext } from "limitwell/store-suite";
import { redis } from "../src/index.ts";
import type { RedisServer } from "./servers.ts";

/** Redis has all that a test for stores may need, and is on this computer. So one that doesn't run looks at nothing. */
export const mayNotSkip: TestContext = {
  skip: (reason) => {
    throw new Error(`Didn't run: ${reason}`);
  },
};

let apps = 0;

/** An app that no other test has. */
export function newApp(): string {
  return `app-${process.pid}-${++apps}`;
}

const READS_CLOCK = "clock[2] / 1000";

/**
 * A function that sends commands, with the clock of the server so many milliseconds ahead in every script. It shows its
 * connection, as the client itself does.
 */
export function sendWithClock(
  client: Redis,
  aheadMs: () => number,
): (command: string[]) => Promise<unknown> {
  const send = async (command: string[]) => {
    const [name = "", ...rest] = setClockAhead(command, aheadMs());
    return client.call(name, ...rest);
  };
  return showConnection(send, client);
}

/** The same command, with the clock of the server so many milliseconds ahead in its script. */
export function setClockAhead(command: readonly string[], aheadMs: number): string[] {
  const [name = "", script = "", ...rest] = command;
  if (aheadMs === 0 || !/^eval/i.test(name)) return [...command];
  if (name === "evalsha") throw new Error("NOSCRIPT, so that the script comes as text");
  return [name, script.replace(READS_CLOCK, `${READS_CLOCK} + (${aheadMs})`), ...rest];
}

/** `client` can be another such function. */
export function showConnection<Send extends (command: string[]) => Promise<unknown>>(
  send: Send,
  client: { readonly stream?: unknown },
): Send {
  return Object.defineProperty(send, "stream", { get: () => client.stream });
}

/** The end of a key is a time on the clock of the server, so a key lives shorter when that clock moves on. */
const MOVE_KEYS = `
for _, key in ipairs(redis.call('KEYS', ARGV[1])) do
  local left = redis.call('PTTL', key) - ARGV[2]
  if left > 0 then redis.call('PEXPIRE', key, left) else redis.call('DEL', key) end
end
`;

/** Moves on, or back, when each key of an app ends. */
export async function moveKeys(client: Redis, app: string, ms: number): Promise<void> {
  await client.call("eval", MOVE_KEYS, "0", `{${app}}:*`, String(ms));
}

/**
 * Stores for the suite. Each has a connection of its own, and the clock that they share can be moved. `change` stands
 * between a store and its connection.
 */
export function openStoresOn(
  server: () => RedisServer,
  change: (send: (command: string[]) => Promise<unknown>, position: number) => typeof send = (
    send,
  ) => send,
): OpenStores {
  return (processes) => {
    const app = newApp();
    const clients = Array.from({ length: processes }, () => new Redis(server().socket));
    let ahead = 0;
    return {
      stores: clients.map((client, i) => {
        const send = sendWithClock(client, () => ahead);
        return redis(change(send, i), { app });
      }),
      moveClock: async (ms) => {
        ahead += ms;
        const [client] = clients;
        if (client !== undefined) await moveKeys(client, app, ms);
      },
      close: () => {
        for (const client of clients) client.disconnect();
      },
    };
  };
}
