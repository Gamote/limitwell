import { NoConnection } from "limitwell/store";
import type { RedisConnection } from "./redis-connection.js";

const DROPS_KEYS =
  "this Redis drops keys when its memory is full, and whoever loses a count starts anew. Set its `maxmemory-policy` to `noeviction`";

/** In a script, since that has a key, by which a cluster client finds the server. */
const READ_MEMORY = "return redis.call('INFO', 'memory')";

/**
 * The sentence for a Redis that drops keys when it is full. Nothing for one that doesn't, or that doesn't say so.
 * Throws only when the connection is lost.
 */
export async function warnOfDroppedKeys(
  connection: RedisConnection,
  key: string,
): Promise<string | undefined> {
  let info: string;
  try {
    info = String(await connection.send(["eval", READ_MEMORY, "1", key]));
  } catch (error) {
    if (error instanceof NoConnection) throw error;
    return undefined;
  }
  const limit = readField(info, "maxmemory");
  const policy = readField(info, "maxmemory_policy");
  const canDrop = limit !== undefined && limit !== "0" && policy !== undefined;
  return canDrop && policy !== "noeviction" ? DROPS_KEYS : undefined;
}

function readField(info: string, name: string): string | undefined {
  return new RegExp(`^${name}:(\\S+)`, "m").exec(info)?.[1];
}
