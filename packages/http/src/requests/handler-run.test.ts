import { describe, expect, it } from "vitest";
import { HandlerRun } from "./handler-run.js";

const failure = new Error("no database");
const throws = () => {
  throw failure;
};

/** How a run looks once its handler has ended. */
async function follow(sendsWhatHandlersGive: boolean, handler: () => unknown) {
  const run = new HandlerRun(sendsWhatHandlersGive);
  const ended = new Promise<void>((resolve) => run.watch(resolve));
  try {
    await run.run(handler);
  } catch {
    // It goes on to the framework.
  }
  await ended;
  const { gaveNothing, hasThrown, mayGoOn } = run;
  return Object.entries({ gaveNothing, hasThrown, mayGoOn })
    .filter(([, holds]) => holds)
    .map(([name]) => name);
}

describe("a handler", () => {
  it.each([
    ["gives a value", () => "in", [], ["mayGoOn"]],
    ["gives a value later", async () => "in", [], ["gaveNothing"]],
    ["gives nothing", () => undefined, ["mayGoOn"], ["mayGoOn"]],
    ["gives nothing later", async () => undefined, ["gaveNothing"], ["gaveNothing"]],
    ["gives an error", () => failure, ["hasThrown"], ["mayGoOn"]],
    ["gives an error later", async () => failure, ["hasThrown"], ["gaveNothing"]],
    ["throws", throws, ["hasThrown"], ["hasThrown"]],
    ["throws later", async () => throws(), ["hasThrown"], ["hasThrown"]],
  ])(
    "that %s is seen for what it means to its framework",
    async (_name, handler, whereItIsSent, elsewhere) => {
      expect(await follow(true, handler)).toEqual(whereItIsSent);
      expect(await follow(false, handler)).toEqual(elsewhere);
    },
  );
});
