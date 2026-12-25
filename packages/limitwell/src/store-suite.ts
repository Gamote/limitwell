import { allTests } from "./stores/suite/all-tests.js";
import type { StoreTest } from "./stores/suite/store-test.js";

export type {
  OpenedStores,
  OpenStores,
  StoreTest,
  TestContext,
} from "./stores/suite/store-test.js";

/**
 * The tests that every store passes, for those who write a store of their own. They know no test framework:
 *
 *     import { storeSuite } from "limitwell/store-suite";
 *     import { it } from "vitest"; // or from "node:test"
 *
 *     for (const { name, run } of storeSuite) it(name, (test) => run(openStores, test));
 *
 * `openStores` is yours, see `OpenStores`. In Jest write `() => run(openStores)`: a test with a parameter has to
 * call it there when it is done, and may not return a promise.
 *
 * What they can't see, you test yourself: which count goes when the store is full, and that this is told; that `check`
 * fails when nothing can be written; that a lost connection rejects with `NoConnection`; and that two stores with the
 * same counts say so in `keptIn`. They also run in one process. With a client that never waits, such as `node:sqlite`,
 * nothing can come in between there, so let several processes use the same counts at once.
 */
export const storeSuite: readonly StoreTest[] = allTests;
