import {
  type Decide,
  type DefineStoreOptions,
  describeThrown,
  NoConnection,
} from "limitwell/store";
import { after, monotonicMs } from "./platform.js";
import { explain, ignore, type Lend, postgresCode, type Rows } from "./postgres-client.js";
import * as sql from "./sql.js";

type Call = Parameters<DefineStoreOptions["change"]>[2];
/** Without a signal, nobody waits for it. */
type Use = Pick<Call, "deadlineMs"> & Partial<Call>;
type Ask = (...statements: readonly string[]) => Promise<readonly Rows[]>;

const MISSING_TABLE = "42P01";
const NOT_ALLOWED = "42501";
/** What a server says that only reads, such as the old one after another has taken over. */
const ONLY_READS = "0A000";

/** After its deadline, Postgres ends a step by itself. When not even that arrives in time, nobody is there. */
const SILENT_MS = 1000;
const CLEAN_EVERY_MS = 10_000;

/** The counts of one app in the table that all apps of the database share. */
export class PostgresTable {
  readonly #lend: Lend;
  /** Every key of the app begins with it. */
  readonly #start: string;
  #cleanAt = 0;
  /** Why the clean-up may not delete. The next request says it, since nobody hears the clean-up. */
  #refusal: unknown;

  constructor(lend: Lend, app: string) {
    this.#lend = lend;
    this.#start = `${app}:`;
  }

  async change(keys: readonly string[], decide: Decide, call: Call): Promise<void> {
    try {
      await this.#stepOrCreate(keys, decide, call);
    } catch (error) {
      if (postgresCode(error) !== NOT_ALLOWED) throw error;
      let user = "";
      await this.#use(call, async (ask) => {
        const [found] = await ask(sql.FIND_USER);
        user = String(found?.[0]?.["user"]);
      });
      // The text to copy goes up to the end of the line.
      throw new Error(
        `${describeThrown(error)}. Run this once as a user who may: ${sql.setUp(user)}`,
        { cause: error },
      );
    }
  }

  async #stepOrCreate(keys: readonly string[], decide: Decide, call: Call): Promise<void> {
    const refusal = this.#refusal;
    this.#refusal = undefined;
    if (refusal !== undefined) throw refusal;
    try {
      await this.#step(keys, decide, call);
    } catch (error) {
      if (postgresCode(error) !== MISSING_TABLE) throw error;
      await this.#use(call, (ask) => ask(begin(call), sql.CREATE_TABLE_ONCE, "COMMIT"));
      await this.#step(keys, decide, call);
    }
  }

  async #step(keys: readonly string[], decide: Decide, call: Call): Promise<void> {
    const own = keys.map((key) => this.#start + key);
    await this.#use(call, async (ask) => {
      const said = await ask(begin(call), sql.lock(own), sql.read(own));
      const values = new Map(said.at(-1)?.map(({ key, value }) => [key, value]));
      const changed = decide(
        own.map((key) => values.get(key)),
        Number(values.get(null)),
      ).map((row) => ({ ...row, key: this.#start + row.key }));
      await (changed.length > 0 ? ask(sql.save(changed), "COMMIT") : ask("COMMIT"));
    });
    // Nobody waits for it, and what fails is tried again. A timer would have to be stopped, and stands still on serverless.
    if (monotonicMs() >= this.#cleanAt)
      void this.#cleanUp(call).catch((error) => {
        if (postgresCode(error) === NOT_ALLOWED) this.#refusal = error;
      });
  }

  async #cleanUp({ deadlineMs }: Call): Promise<void> {
    this.#cleanAt = monotonicMs() + CLEAN_EVERY_MS;
    await this.#use({ deadlineMs }, async (ask) => {
      const said = await ask(begin({ deadlineMs }), sql.DELETE_WHAT_IS_OVER, "COMMIT");
      if (said.at(-2)?.[0]?.["deleted"] === sql.DELETED_AT_MOST) this.#cleanAt = 0;
    });
  }

  /** Lends a connection for one piece of work, and gives it back only when nothing is open there any more. */
  async #use(call: Use, work: (ask: Ask) => Promise<unknown>): Promise<void> {
    const { signal, deadlineMs } = call;
    const connection = await this.#lend().catch(fail);
    if (signal?.aborted) {
      connection.giveBack();
      throw signal.reason;
    }
    let stopWaiting = (): void => {};
    const endLater = (ms: number) => {
      stopWaiting = after(ms, connection.end);
    };
    const whenLate = () => endLater(SILENT_MS);
    if (signal === undefined) endLater(deadlineMs + SILENT_MS);
    signal?.addEventListener("abort", whenLate);
    try {
      await work((...statements) => connection.ask(statements.join(";")).catch(fail));
      connection.giveBack();
    } catch (error) {
      if (postgresCode(error) === ONLY_READS) {
        // The pool would lend this connection again and again, while a new one may lead to the server that writes.
        await connection.ask(sql.END_CONNECTION).catch(ignore);
        connection.end();
        throw new NoConnection(describeThrown(error), { cause: error });
      }
      await connection.ask("ROLLBACK").then(connection.giveBack, connection.end);
      throw error;
    } finally {
      signal?.removeEventListener("abort", whenLate);
      stopWaiting();
    }
  }
}

function begin({ deadlineMs }: Use): string {
  return sql.begin(Math.ceil(deadlineMs), SILENT_MS);
}

function fail(error: unknown): never {
  throw explain(error);
}
