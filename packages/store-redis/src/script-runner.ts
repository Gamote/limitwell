import type { StoreCall } from "limitwell/store";
import type { Command, RedisConnection } from "./redis-connection.js";

const IN_FULL = "eval";
const BY_NAME = "evalsha";

/**
 * Runs scripts by their names. Redis knows a script once it has run it in full, until it restarts. The name is the
 * SHA-1 of the text, and Redis works that out too, since not every platform can do so at once.
 */
export class ScriptRunner {
  readonly #connection: RedisConnection;
  /** Any one of the app, since a cluster client finds the server by the key of a command. */
  readonly #key: string;
  readonly #onForgotten: () => void;
  readonly #names = new Map<string, string>();
  readonly #asked = new Set<string>();

  /** Redis forgets its scripts when it restarts, so `onForgotten` may be the first sign that it did. */
  constructor(connection: RedisConnection, key: string, onForgotten: () => void) {
    this.#connection = connection;
    this.#key = key;
    this.#onForgotten = onForgotten;
  }

  /** The command for this script. How many keys there are, the keys and the arguments go behind it. */
  begin(script: string): Command {
    const name = this.#names.get(script);
    return name === undefined ? [IN_FULL, script] : [BY_NAME, name];
  }

  /** `command` is what `begin` gave, with all that goes behind it. */
  run<Answer>(
    script: string,
    command: Readonly<Command>,
    call: StoreCall,
    read: (said: unknown) => Answer | Promise<Answer>,
  ): Promise<Answer> {
    if (command[0] === IN_FULL)
      return this.#connection.send(
        command,
        (said) => {
          void this.#askForName(script);
          return read(said);
        },
        undefined,
        call,
      );
    return this.#connection.send(command, read, (error) => {
      if (!isUnknownScript(error)) throw error;
      this.#onForgotten();
      // What was sent since then has arrived already, such as the end of this work. So it is too late to begin it.
      if (call.signal.aborted) throw error;
      const [, , ...rest] = command;
      return this.#connection.send([IN_FULL, script, ...rest], read);
    });
  }

  /** Once for each script. Without a name it goes on in full. */
  async #askForName(script: string): Promise<void> {
    if (this.#asked.has(script)) return;
    this.#asked.add(script);
    try {
      const name = await this.#connection.send([
        IN_FULL,
        "return redis.sha1hex(ARGV[1])",
        "1",
        this.#key,
        script,
      ]);
      this.#names.set(script, String(name));
    } catch {
      this.#asked.delete(script);
    }
  }
}

function isUnknownScript(error: unknown): boolean {
  return error instanceof Error && error.message.includes("NOSCRIPT");
}
