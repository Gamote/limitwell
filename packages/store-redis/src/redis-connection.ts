import { describeThrown, NoConnection, type StoreCall } from "limitwell/store";
import { type ClusterClient, ClusterServer, type ConnectionState } from "./cluster-server.js";
import { GroupedWrites } from "./grouped-writes.js";
import { monotonicMs } from "./platform.js";

/**
 * A client of ioredis, iovalkey or node-redis, for one server or for a cluster, or any function that sends one command.
 * The commands have to arrive in the order in which they were given: over one connection to a server, not over a pool. A
 * function of your own can throw a `NoConnection` when its connection is lost; then Redis is left alone at once, and not
 * after some failures.
 */
export type RedisClient =
  | { call(command: string, ...values: string[]): Promise<unknown> }
  | { sendCommand(command: string[]): Promise<unknown> }
  | {
      sendCommand(
        key: string | undefined,
        isReadonly: boolean | undefined,
        command: string[],
      ): Promise<unknown>;
      readonly slots: unknown;
    }
  | ((command: string[]) => Promise<unknown>);

/**
 * Its name in small letters. In capitals, iovalkey doesn't see which keys a command has: it leaves out the prefix that an
 * app has set for them, and asks any server of a cluster. ioredis would turn the name into small letters several times
 * for each command.
 */
export type Command = [name: Lowercase<string>, ...values: string[]];

/** A look for the server with our counts gets so much time, and so much more for each one before it that has no end yet. */
const LOOK_MS = 2000;
const LONGER_MS = 500;

/** The client of the app. It is used, and never closed or changed. */
export class RedisConnection {
  readonly #client: RedisClient;
  /** Every key of the app begins with it. In a cluster it says which server has them. */
  readonly #start: string;
  readonly #cluster: ClusterServer | undefined;
  readonly #writes = new GroupedWrites();
  /** The client for the server with our counts: that of the app, or one of those that its cluster client has. */
  #server: ConnectionState | undefined;
  /** With this server, which is another one once our data has moved. */
  #wasConnected = false;
  /** Somebody has waited for the first connection until the deadline, and that command is still on its way. */
  #waitedInVain = false;
  #openLooks = 0;
  #nextLookAt = 0;
  /** Which connection there was the last time, and how many of them there were. */
  #lastServer: unknown;
  #lastShown: unknown;
  #connections = 0;

  constructor(client: RedisClient, start: string) {
    this.#client = client;
    this.#start = start;
    if (isClusterClient(client)) this.#cluster = new ClusterServer(client, start);
    else this.#server = client as ConnectionState;
  }

  /** Another number for each connection to the server with our counts. Absent when the client can't tell. */
  get current(): number | undefined {
    const server = this.#findServer();
    const shown = server?.stream ?? server?.socketEpoch;
    if (shown === undefined) return undefined;
    if (shown !== this.#lastShown || server !== this.#lastServer) {
      this.#lastServer = server;
      this.#lastShown = shown;
      this.#connections++;
    }
    return this.#connections;
  }

  /** `read` gets the answer, and `whenFailed` the error with what it means for Limitwell. */
  send<Answer = unknown>(
    command: Readonly<Command>,
    read: (said: unknown) => Answer | Promise<Answer> = asItIs,
    whenFailed: (error: unknown) => Answer | Promise<Answer> = fail,
    call?: StoreCall,
  ): Promise<Answer> {
    const server = this.#findServer();
    // A client keeps commands until it is connected. For a first connection that is right, since it may take a
    // moment. Later they would only pile up. An answer alone doesn't count as that connection: node-redis hands on the
    // first ones a little before it says that it is there, and would lose what comes in between.
    const isConnected = this.#isConnected();
    if (isConnected) this.#wasConnected = true;
    else if (this.#wasConnected || this.#waitedInVain) {
      this.#lookForServer();
      return Promise.reject(new NoConnection("the client has no connection to Redis"));
    }
    this.#writes.beforeWrite(server?.stream);
    const said = this.#pass(command as Command);
    if (!isConnected) this.#noteWait(said, call);
    // One promise behind that of the client, and not one for each step, since every request pays for each.
    return said.then(read, (error) => whenFailed(this.#explain(error)));
  }

  /** Absent when a cluster client knows none at the moment. The last one stays in `#server`. */
  #findServer(): ConnectionState | undefined {
    if (this.#cluster === undefined) return this.#server;
    const found = this.#cluster.find();
    if (found !== undefined && found !== this.#server) {
      // Our data has moved, and the client connects to the new server with the first command for it.
      this.#wasConnected = false;
      this.#server = found;
    }
    return found;
  }

  /** For a command that waits for the first connection. Its answer can come long after nobody waits for it any more. */
  #noteWait(said: Promise<unknown>, call: StoreCall | undefined): void {
    const note = (isInVain: boolean) => () => {
      this.#waitedInVain = isInVain;
    };
    call?.signal.addEventListener("abort", note(true), { once: true });
    // A failure counts too, or a client that never says that it is connected would get nothing any more.
    said.then(note(false), note(false));
  }

  /** The client keeps each look until its server is there, so they get rarer while none of them ends. */
  #lookForServer(): void {
    const now = monotonicMs();
    if (this.#cluster === undefined || now < this.#nextLookAt) return;
    this.#nextLookAt = now + LOOK_MS + this.#openLooks * LONGER_MS;
    this.#openLooks++;
    const end = () => {
      this.#openLooks--;
      this.#nextLookAt = 0;
    };
    this.#cluster.renew().then(end, end);
  }

  #pass(command: Command): Promise<unknown> {
    const client = this.#client;
    try {
      // What an app wraps around its client may answer without a promise.
      if (typeof client === "function") return Promise.resolve(client(command));
      if ("call" in client) return Promise.resolve(client.call(...command));
      if ("slots" in client)
        return Promise.resolve(client.sendCommand(this.#start, false, command));
      return Promise.resolve(client.sendCommand(command));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** A function can't tell, so it counts as connected. */
  #isConnected(): boolean {
    if (this.#server === undefined) return false;
    const { status, isReady } = this.#server;
    if (typeof status === "string") return status === "ready";
    return typeof isReady === "boolean" ? isReady : true;
  }

  #explain(thrown: unknown): unknown {
    const error = withoutArguments(thrown);
    const message = describeThrown(error);
    // What a cluster says while it moves data or chooses another server, and it is over in a while. To a client for one
    // server alone, the last two say that it is the wrong one.
    const passes = /CLUSTERDOWN|TRYAGAIN/.test(message);
    if (passes || (this.#cluster && /MOVED|READONLY/.test(message)))
      return new NoConnection(message, { cause: error });
    if (message.includes("MOVED"))
      return new Error(
        `the client asks one server of a Redis Cluster, and another one has the counts of this app. Pass the client for the whole cluster to redis() (${message})`,
        { cause: error },
      );
    if (message.includes("READONLY"))
      return new Error(
        `the client is connected to a replica, which can't count. After a failover it has to connect again; ioredis does so with \`reconnectOnError\` (${message})`,
        { cause: error },
      );
    // Before its first connection a client for one server that keeps no commands refuses them, and is there a moment
    // later. That of a cluster connects to our server only with a command, so there a failure says that it is gone.
    const isLost = !this.#isConnected() && (this.#wasConnected || this.#cluster !== undefined);
    if (!isLost && !isFromTheNetwork(thrown)) return error;
    this.#lookForServer();
    return new NoConnection(message, { cause: error });
  }
}

/** Those of all three show their slots, and no other client does. */
export function isClusterClient(client: object): client is ClusterClient {
  return "slots" in client;
}

function asItIs<Answer>(said: unknown): Answer {
  return said as Answer;
}

function fail(error: unknown): never {
  throw error;
}

/**
 * ioredis and iovalkey write the command that failed into the error, which ends in the log of the app. The arguments are
 * a whole script, or the password when the login failed. The app can hold the same error, so it isn't changed.
 */
function withoutArguments(error: unknown): unknown {
  if (!(error instanceof Error && "command" in error)) return error;
  const { message, name, stack, command } = error;
  const { name: which } = (command ?? {}) as { readonly name?: unknown };
  return Object.assign(new Error(message), { name, stack, command: { name: which } });
}

/** Errors of the operating system have a code such as `ECONNREFUSED`, and an answer of Redis has none. */
function isFromTheNetwork(error: unknown): boolean {
  const { code } = (error ?? {}) as { readonly code?: unknown };
  return typeof code === "string" && /^E[A-Z]+$/.test(code);
}
