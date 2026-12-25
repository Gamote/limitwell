import { defineLimits, type LimitMap } from "../src/index.ts";
import { BreakableStore } from "./breakable-store.ts";

/** Two processes of one app, with the store that they share. */
export function openProcesses<const L extends LimitMap>(limits: L) {
  const store = new BreakableStore();
  const createProcess = () =>
    defineLimits(limits, { store: store.forOtherProcess(), log: () => undefined });
  return { store, here: createProcess(), elsewhere: createProcess() };
}

export type Asked = () => Promise<{ readonly ok: boolean }>;

/** How many of so many get in, one after the other. */
export async function countAllowed(times: number, ask: Asked): Promise<number> {
  let allowed = 0;
  for (let i = 0; i < times; i++) if ((await ask()).ok) allowed++;
  return allowed;
}
