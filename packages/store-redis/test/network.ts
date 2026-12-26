import { once } from "node:events";
import { rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";

/** The way to a server, which a test can break. */
export interface Network {
  /** Clients connect to this file instead of the server's. */
  readonly socket: string;
  /** The server does what the next command says, and then the connection breaks before the answer is there. */
  loseNextAnswer(): void;
  /**
   * The connection of the next command breaks, or that of a later one when some are skipped. The command itself arrives
   * when somebody calls what this answers, which waits until the server has done it.
   */
  holdCommand(skipped?: number): () => Promise<void>;
  /** Every answer from now on is on its way for so long. */
  delayAnswers(ms: number): void;
  /**
   * Every connection of now stays open, and nothing arrives over it any more. A new one leads to the server again, and
   * the answer comes with the first of them.
   */
  vanish(): Promise<void>;
  close(): Promise<void>;
}

export async function openNetwork(serverSocket: string): Promise<Network> {
  const socket = `${serverSocket}.network`;
  const open = new Set<Socket>();
  let losesNext = false;
  let skips = 0;
  let hold: ((arrive: () => Promise<unknown>) => void) | undefined;
  let delayMs = 0;
  let timesVanished = 0;
  const network = createServer((client) => {
    const server = connect(serverSocket);
    let isHeld = false;
    const openedAfter = timesVanished;
    const isGone = () => timesVanished > openedAfter;
    const hangUp = () => {
      client.destroy();
      server.destroy();
    };
    for (const end of [client, server]) {
      open.add(end);
      end.on("error", hangUp).on("close", () => {
        open.delete(end);
        if (!isHeld) hangUp();
      });
    }
    client.on("data", (data: Buffer) => {
      if (isGone()) return;
      if (hold === undefined || skips-- > 0) {
        server.write(data);
        return;
      }
      isHeld = true;
      hold(() => {
        server.write(data);
        return once(server, "data");
      });
      hold = undefined;
      client.destroy();
    });
    const onTheirWay: Buffer[] = [];
    const deliverNext = () => client.write(onTheirWay.shift() ?? "");
    server.on("data", (data: Buffer) => {
      if (isHeld || isGone()) return;
      if (losesNext) {
        losesNext = false;
        hangUp();
        return;
      }
      // Answers never overtake each other, also when the delay ends.
      onTheirWay.push(data);
      if (delayMs === 0 && onTheirWay.length === 1) deliverNext();
      else setTimeout(deliverNext, delayMs);
    });
  });
  network.listen(socket);
  await once(network, "listening");
  return {
    socket,
    loseNextAnswer: () => {
      losesNext = true;
    },
    holdCommand: (skipped = 0) => {
      skips = skipped;
      let arrive: (() => Promise<unknown>) | undefined;
      hold = (held) => {
        arrive = held;
      };
      return async () => {
        if (arrive === undefined) throw new Error("No command has come since");
        await arrive();
      };
    },
    delayAnswers: (ms) => {
      delayMs = ms;
    },
    vanish: async () => {
      timesVanished++;
      await once(network, "connection");
    },
    close: async () => {
      network.close();
      for (const end of open) end.destroy();
      await rm(socket, { force: true });
    },
  };
}
