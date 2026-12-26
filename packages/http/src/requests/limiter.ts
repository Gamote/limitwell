import type { Adapter } from "limitwell/adapter";
import type { Framework } from "./framework.js";
import type { CheckedOptions } from "./options.js";

/** The limits of an app, and how they are asked about its requests. */
export interface Limiter {
  readonly adapter: Adapter;
  readonly options: CheckedOptions;
  readonly framework: Framework;
}
