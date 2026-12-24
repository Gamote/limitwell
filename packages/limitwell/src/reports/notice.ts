/** What a notice is about. This list may grow. */
export const NoticeCode = {
  /** A limit was decided without the store. */
  STORE_DOWN: "STORE_DOWN",
  /** The store answers again. */
  STORE_BACK: "STORE_BACK",
  /** The store may lose counts, or has lost some, so limits can be looser than they say. */
  STORE_FORGETS: "STORE_FORGETS",
  /** Each process counts alone. */
  MEMORY_IN_PRODUCTION: "MEMORY_IN_PRODUCTION",
  /** A request didn't say who it is. */
  CALLER_MISSING: "CALLER_MISSING",
  /** A caller is an IPv6 address as it came, and one home has countless of them. */
  CALLER_IS_RAW_IPV6: "CALLER_IS_RAW_IPV6",
  /** Whose requests a limit counts, of several callers that a call names. */
  CALLER_UNCLEAR: "CALLER_UNCLEAR",
  /** One caller fills the line of a limit that all share. */
  CALLER_FILLS_LINE: "CALLER_FILLS_LINE",
  /** The number of a limit can't be used. */
  SIZE_UNUSABLE: "SIZE_UNUSABLE",
  /** The day on which a quota begins for a caller can't be used. */
  BEGINS_UNUSABLE: "BEGINS_UNUSABLE",
  /** A cost is missing, or can't be used. */
  COST_UNUSABLE: "COST_UNUSABLE",
  /** A request costs more than its limit can ever hold. */
  NEVER_FITS: "NEVER_FITS",
  /** A log-only limit would have refused. */
  WOULD_REFUSE: "WOULD_REFUSE",
  /** Work ran longer than `longestWork`. */
  WORK_TOO_LONG: "WORK_TOO_LONG",
  /** The work of a route can't be seen to end. */
  WORK_END_NOT_SEEN: "WORK_END_NOT_SEEN",
  /** Callers behind a proxy count as one. */
  PROXY_NOT_TRUSTED: "PROXY_NOT_TRUSTED",
  /** Callers can make up their address. */
  FRAMEWORK_TRUSTS_EVERY_PROXY: "FRAMEWORK_TRUSTS_EVERY_PROXY",
  /** Something protects nothing. */
  NOT_USED: "NOT_USED",
  /** Nobody looked whether an answer was a refusal. */
  ANSWER_NOT_READ: "ANSWER_NOT_READ",
  /** A request had one caller on arrival, and another one later. */
  CALLER_KNOWN_LATER: "CALLER_KNOWN_LATER",
  /** An attempt was refused before its limit on failures was asked. */
  FAILURE_NOT_LIMITED: "FAILURE_NOT_LIMITED",
  /** Many attempts were refused, and none of them counted as a failure. */
  FAILURE_NOT_SEEN: "FAILURE_NOT_SEEN",
  /** A pause was made, or its time can't be used. */
  PAUSED: "PAUSED",
  /** The override changed, or can't be used. */
  OVERRIDDEN: "OVERRIDDEN",
  /** A function of the app threw. */
  CALLBACK_FAILED: "CALLBACK_FAILED",
} as const;
export type NoticeCode = (typeof NoticeCode)[keyof typeof NoticeCode];

/** Something a person should know. */
export interface Notice {
  readonly code: NoticeCode;
  /** What happened, what it means, and what to write instead. */
  readonly message: string;
  /** The `name` from the options of `defineLimits`. */
  readonly limiter: string;
  readonly limit?: string;
  readonly route?: string;
  /** What was thrown, when something was. */
  readonly error?: unknown;
  /** How many of this kind there were since the last one that was written to the log. */
  readonly count: number;
}
