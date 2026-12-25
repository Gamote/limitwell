import { writeWarning } from "../../platform/console.js";
import { randomId } from "../../platform/random.js";
import { isMemory } from "../memory/memory.js";
import type { Store } from "../store.js";
import { EndlessCalls } from "./endless-calls.js";
import { StoreProcess } from "./store-process.js";
import { TestClock, TooSlowError } from "./time.js";

/**
 * Written by you, and called by each test, once more when it was too slow: it opens stores that keep their counts in one place, one for
 * each process that the test plays. Every test names its counts, limiters and processes anew, so the place may
 * hold counts of other tests, and tests may run side by side.
 */
export type OpenStores = (processes: number) => OpenedStores | Promise<OpenedStores>;

/** The stores of one test, and what it can do with them. */
export interface OpenedStores {
  /**
   * As many as were asked for. Make each as a process of its own would: with a connection of its own, and with
   * nothing that only the memory of this process shares. For a store that isn't shared, one is enough.
   */
  readonly stores: readonly Store[];
  /**
   * Write `false` for a store whose counts end with its process, as those of `memory()` do. Then no test plays a
   * process that is gone, or a call that arrives twice. Default: true.
   */
  readonly shared?: boolean;
  /**
   * Moves the clock of all these stores by so many milliseconds, ahead or, below 0, back. From there it goes on
   * running. The tests then move it instead of waiting, and are over sooner. Leave it out for a store whose clock
   * you can't move: they wait, and those that set it back say that they didn't run.
   */
  readonly moveClock?: (ms: number) => unknown;
  /** Called when the test is over, also when it failed. Close here what you opened. */
  readonly close?: () => unknown;
}

/** What Vitest and `node:test` hand to a running test. */
export interface TestContext {
  /** Marks the test as one that didn't run, with its reason. */
  readonly skip: (reason: string) => unknown;
}

/** One rule of the contract as a test, for any test framework. */
export interface StoreTest {
  /** The rule that the test checks. */
  readonly name: string;
  /**
   * Rejects when the store breaks the rule. Some rules don't apply to every store, and some look at what lasts for a
   * fraction of a second and find it over, also after several tries. Such a test is marked as skipped with its
   * reason when you hand on what your test runner gives you, and else says so on the console.
   */
  readonly run: (openStores: OpenStores, context?: TestContext) => Promise<void>;
}

/** What a test needs, and not every store has. */
export const Need = {
  /** Counts that live longer than the process which made them. */
  SHARED_STORE: "SHARED_STORE",
  /** Any store but `memory()`. */
  CAN_FAIL: "CAN_FAIL",
  MOVABLE_CLOCK: "MOVABLE_CLOCK",
} as const;
export type Need = (typeof Need)[keyof typeof Need];

export interface StoreTestTools {
  /** Three processes on the same counts. In a store that isn't shared, three limiters of one process. */
  readonly processes: readonly [StoreProcess, StoreProcess, StoreProcess];
  readonly clock: TestClock;
}

interface StoreTestDefinition {
  readonly name: string;
  readonly needs?: readonly Need[];
  readonly test: (tools: StoreTestTools) => Promise<void>;
}

const PROCESSES = 3;
/** So often a test begins when it was too slow, or when the clock was corrected. */
const TRIES = 5;

const REASONS: Readonly<Record<Need, string>> = {
  SHARED_STORE:
    "openStores says `shared: false`, so these counts end with their process, and no client sends a check twice",
  CAN_FAIL:
    "this is memory() itself, which others are compared with, and which hears of no end twice since it never fails",
  MOVABLE_CLOCK: "openStores gave no moveClock, so the clock of this store stays as it is",
};

/** What a test found while the computer corrected its clock. It may come from that, and may be a broken rule. */
class Doubtful {
  readonly error: unknown;

  constructor(error: unknown) {
    this.error = error;
  }
}

export function defineStoreTest(definition: StoreTestDefinition): StoreTest {
  const { name } = definition;
  const run = async (openStores: OpenStores, context?: TestContext): Promise<void> => {
    let outcome = await tryOnce(openStores, definition);
    for (let tries = 1; typeof outcome === "object" && tries < TRIES; tries++)
      outcome = await tryOnce(openStores, definition);
    if (outcome === undefined) return;
    if (outcome instanceof Doubtful) throw outcome.error;
    sayThatItDidNotRun(name, outcome instanceof TooSlowError ? saySlow(outcome) : outcome, context);
  };
  return { name, run };
}

/** Why a test couldn't look. */
type WhyNot = string | TooSlowError | Doubtful;

/** Answers nothing when the store keeps the rule. */
async function tryOnce(
  openStores: OpenStores,
  definition: StoreTestDefinition,
): Promise<WhyNot | undefined> {
  const opened = await openStores(PROCESSES);
  const calls = new EndlessCalls();
  const close = async () => calls.expectEnd("close", opened.close?.());
  let whyNot: WhyNot | undefined;
  try {
    whyNot = await look(opened, calls, definition);
  } catch (error) {
    // It says more than an error of closing, which may wait for the very call that never ended.
    await close().catch(() => {});
    throw error;
  }
  await close();
  return whyNot;
}

async function look(
  opened: OpenedStores,
  calls: EndlessCalls,
  { needs = [], test }: StoreTestDefinition,
): Promise<WhyNot | undefined> {
  const clock = new TestClock(opened.moveClock);
  try {
    const missing = whatIsMissing(opened, needs);
    if (missing === undefined) await runOn(opened, clock, calls, test);
    return missing;
  } catch (error) {
    if (error instanceof TooSlowError) return error;
    if (clock.wasCorrected()) return new Doubtful(error);
    throw error;
  }
}

async function runOn(
  opened: OpenedStores,
  clock: TestClock,
  calls: EndlessCalls,
  test: StoreTestDefinition["test"],
): Promise<void> {
  const keys = randomId();
  for (const store of opened.stores) store.onNotice?.(() => {});
  const open = (index: number) => new StoreProcess(pickStore(opened, index), keys, clock, calls);
  await test({ processes: [open(0), open(1), open(2)], clock });
}

function pickStore({ stores, shared = true }: OpenedStores, index: number): Store {
  const store = stores[shared ? index : 0];
  if (store !== undefined) return store;
  throw new Error(
    `openStores(${PROCESSES}) gave ${stores.length} stores. A shared store needs one for each process. When its counts end with their process, write \`shared: false\` beside \`stores\``,
  );
}

function whatIsMissing(
  { stores, shared = true, moveClock }: OpenedStores,
  needs: readonly Need[],
): string | undefined {
  const [store] = stores;
  if (store === undefined) return undefined;
  const isMissing = {
    [Need.SHARED_STORE]: !shared,
    [Need.CAN_FAIL]: isMemory(store),
    [Need.MOVABLE_CLOCK]: moveClock === undefined,
  };
  const missing = needs.find((need) => isMissing[need]);
  return missing === undefined ? undefined : REASONS[missing];
}

function saySlow({ message }: TooSlowError): string {
  return `this computer or the way to the store was too slow, ${TRIES} times in a row: ${message}`;
}

function sayThatItDidNotRun(name: string, reason: string, context: TestContext | undefined): void {
  if (typeof context?.skip === "function") context.skip(reason);
  else writeWarning(`Did not run: "${name}". The reason: ${reason}.`);
}
