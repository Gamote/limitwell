import { type Duration, LimitError } from "limitwell";
import { defineStore, describe, readOptions, type Store } from "limitwell/store";
import { openClient, type PostgresClient } from "./postgres-client.js";
import { PostgresTable } from "./postgres-table.js";

/** What `postgres()` has to know besides the client. */
export interface PostgresOptions {
  /** Your app's name: letters, digits, `.`, `_` and `-`. Two apps in one database count apart. */
  app: string;
  /** The longest a request waits for one answer of Postgres. Default: half a second. */
  deadline?: Duration | undefined;
}

const APP_NAME = /^[\w.-]{1,64}$/;

/** Keeps the counts in Postgres, for all processes together. Uses your client and never closes it. */
export function postgres(client: PostgresClient, options: PostgresOptions): Store {
  const lend = openClient(client);
  const { app, deadline } = readOptions(options, ["app", "deadline"], "postgres()");
  if (typeof app !== "string" || !APP_NAME.test(app))
    throw new LimitError(
      `The \`app\` of postgres() is ${describe(app)}. It becomes a part of every key, so write up to 64 letters, digits, ".", "_" and "-", such as { app: "shop" }`,
    );
  const table = new PostgresTable(lend, app);
  return defineStore({
    name: "Postgres",
    deadline: deadline as Duration,
    keptIn: () => ({ client, name: app }),
    change: (keys, decide, call) => table.change(keys, decide, call),
  });
}
