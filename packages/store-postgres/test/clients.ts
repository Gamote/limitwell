import { Pool } from "pg";
import postgresJs from "postgres";
import type { PostgresClient } from "../src/index.ts";
import type { Address } from "./servers.ts";

export interface OpenClient {
  readonly client: PostgresClient;
  close(): Promise<void>;
}

export interface ClientKind {
  readonly name: string;
  /** With so many connections at most. */
  readonly open: (address: Address, max?: number) => OpenClient;
}

export const clientKinds: readonly ClientKind[] = [
  {
    name: "pg",
    open: (address, max = 10) => {
      const pool = new Pool({ ...address, max });
      pool.on("error", () => {});
      return { client: pool, close: () => pool.end() };
    },
  },
  {
    name: "postgres.js",
    open: (address, max = 10) => {
      const client = postgresJs({ ...address, max });
      return { client, close: () => client.end() };
    },
  },
];
