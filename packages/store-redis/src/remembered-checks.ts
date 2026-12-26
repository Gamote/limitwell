import { REMEMBER_CALLS_MS } from "limitwell/store";
import { monotonicMs } from "./platform.js";
import type { RedisConnection } from "./redis-connection.js";
import { CALLS_IN_A_KEY, nameOfCalls, nameOfChecks } from "./scripts/first-answer.js";

/**
 * Then all are forgotten, since most of so many limiters have long been closed. A check that an app asks again right then
 * can count twice, which only refuses its caller sooner.
 */
const PROCESSES_AT_MOST = 10_000;

/** A key in which Redis remembers checks of a process that come one after the other. */
export interface ChecksKey {
  readonly key: string;
  readonly position: number;
  /** Over which all of them have to be asked and answered. */
  readonly connection: number | undefined;
  /** How many have no answer yet, or one after which a copy of the check can still arrive. */
  unsure: number;
  /** When it was used last, once the next key of the process has begun. */
  olderSince: number | undefined;
}

/**
 * Knows which checks Redis can forget. It remembers a check for a client that sends it again, and over one connection
 * no copy arrives after the answer. So a key can go when all checks in it were answered over the connection on which
 * they left. All others go by themselves, two minutes after the last check.
 *
 * In a cluster one order is left. While our data moves key by key, the old server sends a check on to the new one. When
 * that second connection breaks, ioredis and iovalkey ask again, and the first copy may arrive once the key has gone, so
 * after the rest of its checks. Then it counts twice, which only refuses its caller sooner.
 *
 * An app that puts something of its own around the store can ask again with the same number. A check that never had an
 * answer counts once then too. One whose answer has arrived, also after the app gave up waiting for it, can count once
 * more: nobody gets in for nothing by it.
 */
export class RememberedChecks {
  readonly #connection: Pick<RedisConnection, "current">;
  readonly #keyFor: (key: string) => string;
  /** The key of the newest checks of each process. */
  readonly #newest = new Map<string, ChecksKey>();
  /** Those before it that have a check without an answer, by their keys. What was used last stands last. */
  readonly #older = new Map<string, ChecksKey>();
  readonly #answered: string[] = [];

  constructor(connection: Pick<RedisConnection, "current">, keyFor: (key: string) => string) {
    this.#connection = connection;
    this.#keyFor = keyFor;
  }

  /** Where this check is remembered. To be called right before it leaves. */
  begin(process: string, number: number): ChecksKey {
    const position = Math.floor(number / CALLS_IN_A_KEY);
    const newest = this.#newest.get(process);
    if (newest?.position === position) return addCheck(newest);
    const key = this.#keyFor(nameOfChecks(process, position));
    const older = this.#older.get(key);
    if (older !== undefined) {
      this.#keepOlder(older);
      return addCheck(older);
    }
    // The key of these numbers has gone, or goes with the next check, and would take this one along.
    if (newest !== undefined && position < newest.position)
      return createKey(this.#keyFor(nameOfCalls(process, position)), position, undefined);
    if (newest?.unsure === 0) this.#answered.push(newest.key);
    else if (newest !== undefined) this.#keepOlder(newest);
    if (this.#newest.size >= PROCESSES_AT_MOST) this.#newest.clear();
    const next = createKey(key, position, this.#connection.current);
    this.#newest.set(process, next);
    return next;
  }

  /** To be called when Redis has answered a check, and never when it failed. */
  end(checks: ChecksKey): void {
    if (checks.connection === undefined || checks.connection !== this.#connection.current) return;
    checks.unsure--;
    if (checks.unsure > 0 || checks.olderSince === undefined) return;
    if (this.#older.delete(checks.key)) this.#answered.push(checks.key);
  }

  /** A key that the next check has to delete, if there is one. Gives each key once. */
  takeAnswered(): string | undefined {
    return this.#answered.pop();
  }

  /** For a key that the check didn't delete after all. */
  putBack(answered: string): void {
    this.#answered.push(answered);
  }

  /** For as long as Redis keeps it. */
  #keepOlder(checks: ChecksKey): void {
    const now = monotonicMs();
    for (const [key, { olderSince = now }] of this.#older) {
      if (now - olderSince < REMEMBER_CALLS_MS) break;
      this.#older.delete(key);
    }
    checks.olderSince = now;
    this.#older.delete(checks.key);
    this.#older.set(checks.key, checks);
  }
}

function createKey(key: string, position: number, connection: number | undefined): ChecksKey {
  return { key, position, connection, unsure: 1, olderSince: undefined };
}

function addCheck(checks: ChecksKey): ChecksKey {
  checks.unsure++;
  return checks;
}
