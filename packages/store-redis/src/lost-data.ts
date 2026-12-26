import { NoConnection } from "limitwell/store";
import { randomId } from "./platform.js";
import type { RedisConnection } from "./redis-connection.js";

/** As long as the longest period of a limit. */
const LASTS_MS = 366 * 86_400_000;

const LOOK = `
redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return redis.call('GET', KEYS[1])
`;

/**
 * Finds out whether Redis has lost everything, as after a restart without its data. One key holds a text that is made
 * up when the key is missing, so another text than before means that the key was gone.
 */
export class LostData {
  readonly #connection: RedisConnection;
  readonly #key: string;
  #known: string | undefined;

  constructor(connection: RedisConnection, key: string) {
    this.#connection = connection;
    this.#key = key;
  }

  /**
   * True when something was lost since the last look. False when nobody can tell, and at the first look. Throws only
   * when the connection is lost, since another look may tell then.
   */
  async look(): Promise<boolean> {
    try {
      const values = [this.#key, randomId(), String(LASTS_MS)];
      const found = String(await this.#connection.send(["eval", LOOK, "1", ...values]));
      const isLost = this.#known !== undefined && this.#known !== found;
      this.#known = found;
      return isLost;
    } catch (error) {
      if (error instanceof NoConnection) throw error;
      return false;
    }
  }
}
