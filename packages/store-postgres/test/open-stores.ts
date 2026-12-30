import type { OpenStores } from "limitwell/store-suite";
import { type PostgresClient, postgres } from "../src/index.ts";
import type { ClientKind } from "./clients.ts";
import type { PostgresServer } from "./servers.ts";

let apps = 0;

/** An app that no other test has. */
export function newApp(): string {
  return `app-${process.pid}-${++apps}`;
}

const READS_CLOCK = /\b(?:clock_timestamp|now)\(\)/g;

/** The same client, with the clock of the server so many milliseconds ahead in every statement. */
export function withClock(client: PostgresClient, aheadMs: () => number): PostgresClient {
  return withStatements(client, (sql) =>
    aheadMs() === 0
      ? sql
      : sql.replace(READS_CLOCK, (clock) => `(${clock} + interval '${aheadMs()} milliseconds')`),
  );
}

/** The same client, which sends something else to the server. */
export function withStatements(
  client: PostgresClient,
  change: (sql: string) => string,
): PostgresClient {
  if ("reserve" in client)
    return {
      stats: client.stats,
      reserve: async () => {
        const connection = await client.reserve();
        return {
          unsafe: (sql) => connection.unsafe(change(sql)),
          release: () => connection.release(),
        };
      },
    };
  return {
    totalCount: 0,
    connect: async () => {
      const connection = await client.connect();
      return {
        query: (sql) => connection.query(change(sql)),
        on: (event, listener) => connection.on(event, listener),
        off: (event, listener) => connection.off(event, listener),
        release: (ends) => connection.release(ends),
      };
    },
  };
}

/** Stores for the suite. Each has connections of its own, and the clock that they share can be moved. */
export function openStoresOn(server: () => PostgresServer, { open }: ClientKind): OpenStores {
  return (processes) => {
    const app = newApp();
    const opened = Array.from({ length: processes }, () => open(server().address));
    let ahead = 0;
    return {
      stores: opened.map(({ client }) =>
        postgres(
          withClock(client, () => ahead),
          { app },
        ),
      ),
      moveClock: (ms) => {
        ahead += ms;
      },
      close: async () => {
        await Promise.all(opened.map(({ close }) => close()));
      },
    };
  };
}
