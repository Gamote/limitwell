import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

// What often outlives small collections, V8 then makes in old memory at once. That says nothing about who keeps it.
setFlagsFromString("--no-allocation-site-pretenuring");

type Collect = (options?: { readonly type: "minor" }) => void;
let known: Collect | undefined;

/** Node has it only with a flag, which can be set while it runs, and which only contexts made after that know. */
function findCollect(): Collect {
  if (known !== undefined) return known;
  setFlagsFromString("--expose-gc");
  known = runInNewContext("gc") as Collect;
  return known;
}

/** The real one, also where a test moves the time by hand. */
const inNextTurn = setImmediate;
const nextTurn = () => new Promise<void>((resolve) => void inNextTurn(resolve));

/** The memory that is in use, without what nobody can reach any more. */
export function readUsedMemory(): number {
  findCollect()();
  return process.memoryUsage().heapUsed;
}

/**
 * The same with what two small collections leave there, although nobody can reach it any more. Only a large one takes
 * that away, which holds an app up for much longer.
 */
export async function readUsedAfterSmallCollections(): Promise<number> {
  const collect = findCollect();
  for (let i = 0; i < 2; i++) {
    collect({ type: "minor" });
    await nextTurn();
  }
  return process.memoryUsage().heapUsed;
}

/** How many of these are kept by somebody. */
export function countKept(ones: readonly WeakRef<object>[]): Promise<number> {
  return readUntil(0, () => {
    findCollect()();
    return ones.filter((one) => one.deref() !== undefined).length;
  });
}

/** How much more is in use than `before`: once that is no more than `atMost`, or what stays after all. */
export async function readUsedSince(before: number, atMost: number): Promise<number> {
  return (await readUntil(before + atMost, readUsedMemory)) - before;
}

/**
 * V8 itself holds something for some turns now and then, such as while it compiles a function beside us. So this asks again
 * for as long as there is more than `enough`, a hundred times at most.
 */
async function readUntil(enough: number, read: () => number): Promise<number> {
  let found = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 100 && found > enough; i++) {
    await nextTurn();
    found = read();
  }
  return found;
}
