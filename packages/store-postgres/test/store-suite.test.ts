import { storeSuite, type TestContext } from "limitwell/store-suite";
import { afterAll, beforeAll, describe, it } from "vitest";
import { clientKinds } from "./clients.ts";
import { openStoresOn } from "./open-stores.ts";
import { type PostgresServer, startServer } from "./servers.ts";

/** Postgres has all that a test for stores may need. So one that doesn't run looks at nothing. */
const mayNotSkip: TestContext = {
  skip: (reason) => {
    throw new Error(`Didn't run: ${reason}`);
  },
};

describe.each(clientKinds)("a store on Postgres with $name", (kind) => {
  let server: PostgresServer;
  beforeAll(async () => {
    server = await startServer();
  }, 60_000);
  afterAll(() => server?.close());

  for (const { name, run } of storeSuite)
    it(name, () =>
      run(
        openStoresOn(() => server, kind),
        mayNotSkip,
      ),
    );
});
