import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import type { Address } from "./servers.ts";

/** The way to a server, which a test can break. */
export interface Network {
  /** Clients connect here instead. */
  readonly address: Address;
  /** Something happens to the connection over which the next message with this text comes. */
  breakAt(text: string, how: Break): void;
  /** Every connection of now stays open, and nothing arrives over it any more. A new one leads to the server again. */
  vanish(): void;
  /** Every connection breaks, and nobody gets a new one until it opens again. */
  close(): Promise<void>;
  open(): Promise<void>;
}

export const Break = {
  /** It breaks before the server gets the message. */
  BEFORE: "BEFORE",
  /** It breaks before the client gets the answer. */
  AFTER: "AFTER",
  /** It stays open, and neither that message nor anything else arrives over it any more, not even that it ends. */
  SILENT: "SILENT",
} as const;
export type Break = (typeof Break)[keyof typeof Break];

export async function openNetwork(address: Address): Promise<Network> {
  const connections = new Set<{ readonly ends: readonly Socket[]; isSilent: boolean }>();
  let next: { readonly text: string; readonly how: Break } | undefined;
  const network = createServer((client) => {
    const server = connect(address.port, address.host);
    const connection = { ends: [client, server], isSilent: false };
    connections.add(connection);
    const hangUp = () => {
      // Nobody at the other end hears of it either.
      if (connection.isSilent) return;
      connections.delete(connection);
      client.destroy();
      server.destroy();
    };
    for (const end of connection.ends) end.on("error", hangUp).on("close", hangUp);
    let isAnswerLost = false;
    client.on("data", (data) => {
      if (connection.isSilent) return;
      const how = next !== undefined && data.includes(next.text) ? next.how : undefined;
      if (how !== undefined) next = undefined;
      if (how === Break.BEFORE) return hangUp();
      isAnswerLost = how === Break.AFTER;
      connection.isSilent = how === Break.SILENT;
      if (!connection.isSilent) server.write(data);
    });
    server.on("data", (data) => {
      if (connection.isSilent) return;
      if (isAnswerLost) hangUp();
      else client.write(data);
    });
  });
  let port = 0;
  const open = async () => {
    network.listen(port, "127.0.0.1");
    await once(network, "listening");
    port = (network.address() as AddressInfo).port;
  };
  await open();
  return {
    address: { ...address, host: "127.0.0.1", port },
    breakAt: (text, how) => {
      next = { text, how };
    },
    vanish: () => {
      for (const connection of connections) connection.isSilent = true;
    },
    close: async () => {
      if (!network.listening) return;
      network.close();
      for (const { ends } of connections) for (const end of ends) end.destroy();
      await once(network, "close");
    },
    open,
  };
}
