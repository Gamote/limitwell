import { NoConnection } from "limitwell";

/**
 * Should the log of an app show this error, with the line that threw it? Nothing threw when a connection is lost: the trace
 * would lead into Limitwell and the client of the store, and the message says why already. Nor does an error belong in a log
 * that repeats an address with its password, as those of `fetch` and `new URL` do.
 */
export function belongsInLog(error: unknown): boolean {
  return error !== undefined && !(error instanceof NoConnection) && !mayHoldPassword(error);
}

/** Does an address with an `@` stand anywhere in it, also in its fields and causes? */
function mayHoldPassword(error: unknown): boolean {
  // An `import` would make Node load about ten more of its own modules at the start of every app.
  const { inspect } = process.getBuiltinModule("node:util");
  const words = inspect(error, { depth: 10 }).split(/\s/);
  return words.some((word) => {
    // Not the `file:///` of a trace.
    const from = word.search(/(?<!\/)\/\/(?!\/)/);
    return from !== -1 && word.includes("@", from);
  });
}
