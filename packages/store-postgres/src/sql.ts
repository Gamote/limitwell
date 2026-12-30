import type { ChangedText } from "limitwell/store";

/** All apps of a database share it. In a schema of its own, no tool for the tables of the app finds it. */
export const TABLE = "limitwell.counts";

const CREATE_SCHEMA = "CREATE SCHEMA IF NOT EXISTS limitwell";
/** Bytes compare faster than the letters of a language, and keep their order when the system gets a newer version of it. */
const CREATE_COUNTS = `CREATE TABLE IF NOT EXISTS ${TABLE} (key text COLLATE "C" PRIMARY KEY, value text NOT NULL, until bigint NOT NULL); CREATE INDEX IF NOT EXISTS counts_until_idx ON ${TABLE} (until)`;

/** As it has to stand in a statement. */
export const FIND_USER = "SELECT quote_ident(current_user) AS user";

/** For somebody to run by hand, whatever of it is there already: the table, and what a user needs who doesn't own it. */
export function setUp(user: string): string {
  return `${CREATE_SCHEMA}; ${CREATE_COUNTS}; GRANT USAGE ON SCHEMA limitwell TO ${user}; GRANT SELECT, INSERT, UPDATE, DELETE ON ${TABLE} TO ${user};`;
}

/**
 * Several servers may miss the table at the same moment. One makes it, and the others find it then. They look into the
 * catalog, since a function such as `to_regclass` can still answer from before the lock, and `IF NOT EXISTS` alone asks
 * for the right to make a schema also when it is there.
 */
export const CREATE_TABLE_ONCE = `DO $$ BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('${TABLE}', 0));
  IF NOT EXISTS (SELECT FROM pg_namespace WHERE nspname = 'limitwell') THEN ${CREATE_SCHEMA}; END IF;
  IF NOT EXISTS (SELECT FROM pg_tables WHERE schemaname = 'limitwell' AND tablename = 'counts') THEN ${CREATE_COUNTS}; END IF;
END $$`;

/**
 * Begins a step and ends it on the server too when its time is over: a server of the app that vanished would keep its
 * locks. One that only stood still for a moment gets a while longer for its next message. The lock needs this isolation,
 * in which each statement sees what was saved before it, and a database can have another default. Nobody waits for the
 * disk: after a crash of Postgres, what counted in the last half second can be gone.
 */
export function begin(ms: number, longerMs: number): string {
  return `BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE;SET LOCAL synchronous_commit = off;SET LOCAL statement_timeout = ${ms};SET LOCAL idle_in_transaction_session_timeout = ${ms + longerMs}`;
}

export const END_CONNECTION = "SELECT pg_terminate_backend(pg_backend_pid())";

/** Also for keys under which there is no row yet, which a lock on rows wouldn't hold. */
export function lock(keys: readonly string[]): string {
  return `SELECT pg_advisory_xact_lock(hashtextextended(key, 0)) FROM unnest(ARRAY[${list(keys)}]) AS key`;
}

/** The time stands in the row without a key, in whole milliseconds, since a fraction makes every saved count longer. */
export function read(keys: readonly string[]): string {
  return `SELECT NULL AS key, floor(extract(epoch FROM clock_timestamp()) * 1000)::text AS value UNION ALL SELECT key, value FROM ${TABLE} WHERE key IN (${list(keys)})`;
}

/** While neither index of a row changes, Postgres has half the work and writes half as much. */
const UNTIL_STEP_MS = 60_000;

export function save(rows: readonly ChangedText[]): string {
  const values = rows.map(({ key, value, until }) => {
    const later = Math.ceil(until / UNTIL_STEP_MS) * UNTIL_STEP_MS;
    return `(${quote(key)}, ${quote(value)}, ${later})`;
  });
  return `INSERT INTO ${TABLE} (key, value, until) VALUES ${values.join(", ")} ON CONFLICT (key) DO UPDATE SET value = excluded.value, until = excluded.until`;
}

export const DELETED_AT_MOST = 1000;

/**
 * The order makes Postgres use its index, also while it knows nothing about the table yet. It finds the rows again by
 * their place, which nobody can change while they are locked. By their keys, it would read as much of the disk once more.
 */
export const DELETE_WHAT_IS_OVER = `WITH gone AS (DELETE FROM ${TABLE} WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${TABLE} WHERE until < (extract(epoch FROM now()) * 1000)::bigint ORDER BY until LIMIT ${DELETED_AT_MOST} FOR UPDATE SKIP LOCKED)) RETURNING 1) SELECT count(*)::int AS deleted FROM gone`;

function list(texts: readonly string[]): string {
  return texts.map(quote).join(", ");
}

/** A backslash means itself or not, by a setting of the database. With an E in front it is the same everywhere. */
function quote(text: string): string {
  const quoted = `'${text.replaceAll("'", "''")}'`;
  return text.includes("\\") ? `E${quoted.replaceAll("\\", "\\\\")}` : quoted;
}
