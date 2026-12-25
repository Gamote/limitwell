import { LimitError } from "../limits/limit-error.js";
import { describe } from "../reports/describe.js";
import type { Adapter } from "./adapter.js";
import { ADAPTER, type Limits } from "./limits.js";
import type { LimitMap } from "./who.js";

/**
 * What a package needs to connect a framework with the limits of an app. It is one object for each `defineLimits`, so it
 * also tells whether two are the same.
 */
export function adapterOf<L extends LimitMap>(limits: Limits<L>): Adapter {
  const adapter = (limits as { readonly [ADAPTER]?: Adapter } | undefined)?.[ADAPTER];
  if (adapter === undefined)
    throw new LimitError(
      `adapterOf() takes what defineLimits() gives, and no copy of it. It got ${describe(limits)}`,
    );
  return adapter;
}
