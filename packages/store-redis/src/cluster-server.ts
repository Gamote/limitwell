/** What a client for one server shows of its connection: ioredis and iovalkey the first two, node-redis the others. */
export interface ConnectionState {
  readonly status?: unknown;
  /**
   * Where ioredis and iovalkey write each command by itself, another one for each connection. node-redis writes those of
   * a turn together.
   */
  readonly stream?: unknown;
  readonly isReady?: unknown;
  /** Which connection of node-redis this is. */
  readonly socketEpoch?: unknown;
}

interface NodeClient extends ConnectionState {
  readonly options: { readonly host?: string; readonly port?: number };
}

/** What finds a server in a cluster client of ioredis or iovalkey: the addresses of each slot, the main server first. */
interface IoredisCluster {
  readonly slots: readonly (readonly string[] | undefined)[];
  nodes(): readonly NodeClient[];
  /** Asks a server for them again. */
  refreshSlotsCache(whenDone: () => void): void;
  call(command: string, ...values: string[]): Promise<unknown>;
}

interface NodeRedisCluster {
  readonly slots: readonly (
    | { readonly master: { readonly client?: ConnectionState } }
    | undefined
  )[];
  sendCommand(key: undefined, isReadonly: boolean, command: string[]): Promise<unknown>;
}

export type ClusterClient = (IoredisCluster | NodeRedisCluster) & {
  /** Of ioredis and iovalkey, which put the prefix before every key. */
  readonly options?: { readonly keyPrefix?: unknown };
};

/**
 * The server of a cluster that has all keys of an app. A cluster client has a client of its own for each server, and only
 * that one shows whether its connection is there: the cluster client says that it is ready while one of them is gone.
 */
export class ClusterServer {
  readonly #client: ClusterClient;
  readonly #start: string;
  readonly #slot: number;
  #address: string | undefined;
  #found: ConnectionState | undefined;

  /** Every key of the app begins with `start`. */
  constructor(client: ClusterClient, start: string) {
    this.#client = client;
    this.#start = start;
    this.#slot = slotFor(`${client.options?.keyPrefix ?? ""}${start}`);
  }

  /** The client for that server. Absent when the cluster client knows none at the moment. */
  find(): ConnectionState | undefined {
    const client = this.#client;
    if (!("nodes" in client)) return client.slots[this.#slot]?.master.client;
    const address = client.slots[this.#slot]?.[0];
    if (address === this.#address && this.#found?.status === "ready") return this.#found;
    this.#address = address;
    this.#found = client
      .nodes()
      .find(({ options: { host, port } }) => `${host}:${port}` === address);
    return this.#found;
  }

  /**
   * Lets the client ask which server that is now, and connect to it. By themselves ioredis and iovalkey ask only for a
   * command that they send again, which an app can turn off, and node-redis only once it was connected to that server.
   * This can take for as long as the server is gone.
   */
  async renew(): Promise<void> {
    const client = this.#client;
    const command = ["eval", "return 1", "1", this.#start] as const;
    if ("nodes" in client) {
      await new Promise<void>((done) => client.refreshSlotsCache(done));
      await client.call(...command);
    } else {
      // Sent without its key it goes to any server, and one that doesn't have the key says which one has.
      await client.sendCommand(undefined, false, [...command]);
    }
  }
}

/** Where a cluster keeps a key: the CRC16 of what stands in its first braces, modulo 16,384. */
function slotFor(key: string): number {
  const [, tag = key] = /^[^{]*\{([^}]+)\}/.exec(key) ?? [];
  let crc = 0;
  for (const letter of tag) {
    crc ^= letter.charCodeAt(0) << 8;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
  }
  return crc & 0x3fff;
}
