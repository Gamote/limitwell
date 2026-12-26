import { LimitError, LimitKind, type LimitMap, type Limits, type Refused } from "limitwell";
import { type Adapter, adapterOf } from "limitwell/adapter";

/** Which headers tell callers how much they have left. */
export const HeaderStyle = {
  /** `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`, of the rate or quota that is closest to its end. The same as `true`. */
  X_RATELIMIT: "X_RATELIMIT",
  /**
   * `RateLimit` and `RateLimit-Policy` as in draft 12 of the coming standard, for every rate and quota of the request that
   * counts requests. A later draft gets a word of its own, so an update never changes what your callers read.
   */
  DRAFT_12: "DRAFT_12",
} as const;
export type HeaderStyle = (typeof HeaderStyle)[keyof typeof HeaderStyle];

export interface HeadersOption {
  /**
   * Tells callers with every answer how much they have left: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and
   * `X-RateLimit-Reset`, the seconds until all of it is there again. It speaks of the rate or quota that is
   * closest to its end, never of failures or open work, never of a limit for `everyone`, and never of a limit that only
   * watches. A refusal by one that isn't shown carries none of them. `HeaderStyle.DRAFT_12` sends the coming standard
   * instead, and a list sends both. Default: false, since not everybody wants to show their limits.
   */
  headers?: boolean | HeaderStyle | readonly HeaderStyle[];
}

/** The options of any app, with every default in place. */
export interface CheckedOptions {
  readonly failed: (request: object, reply: object) => unknown;
  readonly refuse?: (refused: Refused, request: object, reply: object) => unknown;
  readonly showsClosestRate: boolean;
  readonly showsEveryLimit: boolean;
  readonly usesProblemDetails: boolean;
}

/** The options as the types ask for them. */
type GivenOptions = Partial<Pick<CheckedOptions, "failed" | "refuse">> &
  HeadersOption & { readonly problemDetails?: boolean };

const OPTIONS = ["failed", "refuse", "headers", "problemDetails"] as const;

/** `calls` names the function that the app gave its limits to: whoever writes an app has never heard of `adapterOf`. */
export function findAdapter<L extends LimitMap>(limits: Limits<L>, calls: string): Adapter {
  try {
    return adapterOf(limits);
  } catch {
    throw new LimitError(
      `${calls}() takes what defineLimits() gives, and no copy of it: ${calls}(defineLimits({ perAddress: rate(100, { minutes: 1 }) }))`,
    );
  }
}

/** `given` comes from an app that may be written without types, and `calls` the function of this name with it. */
export function checkOptions(adapter: Adapter, given: unknown, calls: string): CheckedOptions {
  const options = adapter.readOptions(given, OPTIONS, `${calls}()`) as GivenOptions;
  const { failed = () => false, refuse, headers = false, problemDetails = false } = options;
  checkFunction("failed", failed, "(request, reply) => reply.statusCode === 401");
  if (refuse !== undefined)
    checkFunction("refuse", refuse, '(refused, request, reply) => reply.code(429).send("Later")');
  const attempts = [...adapter.kinds].find(([, kind]) => kind === LimitKind.FAILURES);
  if (attempts !== undefined && options.failed === undefined)
    throw new LimitError(
      `"${attempts[0]}" counts failures, so say what one is: ${calls}(limits, { failed: (request, reply) => reply.statusCode === 401 })`,
    );
  const styles = readStyles(headers);
  return {
    failed,
    ...(refuse === undefined ? {} : { refuse }),
    showsClosestRate: styles.includes(HeaderStyle.X_RATELIMIT),
    showsEveryLimit: styles.includes(HeaderStyle.DRAFT_12),
    usesProblemDetails: problemDetails,
  };
}

function checkFunction(name: string, given: unknown, example: string): void {
  if (typeof given !== "function")
    throw new LimitError(`\`${name}\` has to be a function, such as ${example}`);
}

function readStyles(headers: NonNullable<GivenOptions["headers"]>): readonly HeaderStyle[] {
  if (typeof headers === "boolean") return headers ? [HeaderStyle.X_RATELIMIT] : [];
  const styles: readonly HeaderStyle[] = [headers].flat();
  const unknown = styles.find((style) => !Object.hasOwn(HeaderStyle, style));
  if (unknown !== undefined)
    throw new LimitError(
      `There is no style of headers called "${unknown}". There is: ${Object.keys(HeaderStyle).join(", ")}`,
    );
  return styles;
}
