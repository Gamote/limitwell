import { LimitError } from "limitwell";
import { describe, describeThrown, NoConnection } from "limitwell/store";

/** What is needed of a pool of `pg`. */
interface PgPool {
  connect(): Promise<PgConnection>;
  readonly totalCount: number;
}

interface PgConnection {
  query(sql: string): Promise<unknown>;
  on(event: "error", listener: () => void): unknown;
  off(event: "error", listener: () => void): unknown;
  release(ends?: boolean): void;
}

/** What is needed of the `sql` of postgres.js 4. */
interface PostgresJs {
  reserve(): PromiseLike<PostgresJsConnection>;
  /** Not in version 3, which can lose all its connections for good while Postgres restarts. */
  readonly stats: object;
}

interface PostgresJsConnection {
  unsafe(sql: string): PostgresJsQuery;
  release(): void;
}

interface PostgresJsQuery extends PromiseLike<unknown> {
  /** A connection on which that isn't answered either is closed. */
  cancel(): Promise<unknown>;
}

/** A pool of `pg`, or the `sql` of postgres.js 4. */
export type PostgresClient = PgPool | PostgresJs;

export type Rows = readonly Readonly<Record<string, unknown>>[];

/** One connection, which nobody else uses until it is given back. */
export interface Connection {
  /** Sends statements as one message, and answers with the rows of each. */
  ask(sql: string): Promise<readonly Rows[]>;
  giveBack(): void;
  /** For one whose state nobody knows, or that doesn't answer any more. */
  end(): void;
}

export type Lend = () => Promise<Connection>;

/** The client of the app lends connections. It is never closed or changed. */
export function openClient(client: PostgresClient): Lend {
  const { connect, totalCount, reserve, stats } = (client ?? {}) as Partial<PgPool & PostgresJs>;
  if (typeof reserve === "function") {
    if (stats === undefined)
      throw new LimitError(
        "postgres() got the `sql` of postgres.js 3, which can lose all its connections for good while Postgres restarts. Use version 4, or a pool of pg",
      );
    return async () => usePostgresJs(await (client as PostgresJs).reserve());
  }
  // A single client of `pg` has `connect` too, and would mix the steps of requests that come together.
  if (typeof connect === "function" && typeof totalCount === "number")
    return async () => usePg(await (client as PgPool).connect());
  throw new LimitError(
    `postgres() got ${describe(client)} as its client. Pass a pool of pg, such as new Pool(), or the \`sql\` of postgres.js 4`,
  );
}

function usePg(connection: PgConnection): Connection {
  let isBack = false;
  const giveBack = (ends: boolean) => {
    if (isBack) return;
    isBack = true;
    connection.off("error", ignore);
    connection.release(ends);
  };
  // The pool listens only while a connection rests in it, and an error that nobody hears would end the app. Whoever waits
  // for an answer learns of the loss from that.
  connection.on("error", ignore);
  return {
    ask: async (sql) => {
      const said = (await connection.query(sql)) as { rows: Rows } | { rows: Rows }[];
      return (Array.isArray(said) ? said : [said]).map(({ rows }) => rows);
    },
    giveBack: () => giveBack(false),
    end: () => giveBack(true),
  };
}

export function ignore(): void {}

function usePostgresJs(connection: PostgresJsConnection): Connection {
  let last: PostgresJsQuery | undefined;
  return {
    ask: async (sql) => {
      last = connection.unsafe(sql);
      const said = (await last) as Rows | readonly Rows[];
      return Array.isArray(said[0]) ? (said as readonly Rows[]) : [said as Rows];
    },
    giveBack: () => connection.release(),
    // Inside a transaction, a connection that comes back is closed.
    end: () =>
      void Promise.resolve(last?.cancel())
        .catch(ignore)
        .then(() => connection.release()),
  };
}

/** The SQLSTATE of an error that comes from Postgres itself. */
export function postgresCode(error: unknown): string | undefined {
  // Clients have codes of their own, such as ECONNREFUSED, but none of their errors says how severe it is.
  const { code, severity } = (error ?? {}) as {
    readonly code?: string;
    readonly severity?: string;
  };
  return typeof severity === "string" ? code : undefined;
}

/** Postgres closes the connection with one of these, or the way to it is broken. */
const CONNECTION_IS_LOST = /^(?:08|57P)/;

export function explain(error: unknown): unknown {
  const code = postgresCode(error);
  if (code !== undefined && !CONNECTION_IS_LOST.test(code)) return error;
  return new NoConnection(describeThrown(error), { cause: error });
}
