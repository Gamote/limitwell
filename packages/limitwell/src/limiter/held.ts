/// <reference lib="esnext.disposable" preserve="true" />
import { ignoreRejection } from "../platform/promises.js";
import type { Allowed } from "../reports/answer.js";
import type { HeldWork } from "../work/held-work.js";

/** What work of `run` gets into its hands. */
export function describeHeld(held: HeldWork, { limits }: Pick<Allowed<string>, "limits">) {
  return {
    ok: true as const,
    limits,
    signal: held.signal,
    setCost: (real: Readonly<Record<string, unknown>>) => held.setCost(real),
  };
}

/** What `hold` answers: the same, and the end is told from outside. */
export function describeOpen(held: HeldWork, answer: Pick<Allowed<string>, "limits">) {
  const end = (result?: { readonly failed: boolean }) => {
    const failed = result?.failed;
    if (typeof failed !== "boolean") ignoreRejection(failed ?? result);
    // Whoever says nothing about the end of an attempt has it counted as a failure.
    return held.end(failed ?? true);
  };
  return { ...describeHeld(held, answer), end, [Symbol.asyncDispose]: () => end() };
}
