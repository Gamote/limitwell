import type { ChargedPart } from "../claims/charge.js";
import { LimitKind } from "../limits/limit.js";
import { describe } from "../reports/describe.js";
import { NoticeCode } from "../reports/notice.js";
import type { Notices } from "../reports/notices.js";

/** Fewer can all be meant that way. Many more would never come together in a small app that starts anew every day. */
const ENOUGH = 20;

/** What `failed` has said so far about the work at one limit. */
interface Seen {
  /** How many results said no themselves, and weren't called a failure. */
  plain: number;
  /** The same for those that were only empty. */
  empty: number;
  /** Another result wasn't called a failure either. */
  hasOthers: boolean;
  /** It has called a result a failure, so it can tell. */
  knowsResults: boolean;
  /** It has called an error a failure, so the work may throw for a wrong password. */
  knowsErrors: boolean;
}

/**
 * Finds a `failed` that calls no result a failure, so that nobody is ever refused. That nothing has failed yet is no
 * sign: a limit on API keys can wait for months. A result that says no is one. When it is only empty, others have to be
 * there that weren't, and no error may have counted: work that throws for a wrong password needs no result.
 */
export class MissedFailures {
  readonly #notices: Notices;
  /** By the name of the limit. */
  readonly #seen = new Map<string, Seen>();

  constructor(notices: Notices) {
    this.#notices = notices;
  }

  /** `hasFailed` is what `failed` said about the end of the work. */
  note(
    parts: readonly ChargedPart[],
    end: PromiseSettledResult<unknown>,
    hasFailed: boolean,
  ): void {
    for (const { name, limit } of parts)
      if (limit.kind === LimitKind.FAILURES) this.#noteAt(name, end, hasFailed);
  }

  #noteAt(limit: string, end: PromiseSettledResult<unknown>, hasFailed: boolean): void {
    const seen = this.#seen.get(limit) ?? this.#begin(limit);
    if (seen.knowsResults) return;
    if (end.status === "rejected") seen.knowsErrors ||= hasFailed;
    else if (hasFailed) seen.knowsResults = true;
    else this.#noteUnfailed(limit, seen, end.value);
  }

  #noteUnfailed(limit: string, seen: Seen, value: unknown): void {
    if (value === false || value === null || value === undefined) {
      seen.empty++;
      if (seen.empty >= ENOUGH && seen.hasOthers && !seen.knowsErrors)
        this.#tell(limit, seen.empty, describe(value), "!result");
      return;
    }
    const field = typeof value === "object" ? findNo(value) : undefined;
    if (field === undefined) {
      seen.hasOthers = true;
      return;
    }
    seen.plain++;
    if (seen.plain >= ENOUGH)
      this.#tell(limit, seen.plain, `\`${field}: false\``, `!result.${field}`);
  }

  #begin(limit: string): Seen {
    const seen = {
      plain: 0,
      empty: 0,
      hasOthers: false,
      knowsResults: false,
      knowsErrors: false,
    };
    this.#seen.set(limit, seen);
    return seen;
  }

  #tell(limit: string, count: number, result: string, look: string): void {
    const message = `run() has ended ${count} times with a result such as ${result}, and \`failed\` called none of them a failure. If that is your answer to a wrong password, guesses are not limited here. Let \`failed\` answer true for it, such as \`(result) => ${look}\``;
    this.#notices.tell({ code: NoticeCode.FAILURE_NOT_SEEN, message }, { limit });
  }
}

/** The field with which a result says no itself. */
function findNo(result: object): "ok" | "success" | undefined {
  if (isFalseAt(result, "ok")) return "ok";
  return isFalseAt(result, "success") ? "success" : undefined;
}

/** An answer of ours notes with a getter of its own whether the app has read it, so that one isn't touched. */
function isFalseAt(result: object, name: string): boolean {
  try {
    if (Object.getOwnPropertyDescriptor(result, name)?.get !== undefined) return false;
    return (result as Readonly<Record<string, unknown>>)[name] === false;
  } catch {
    return false;
  }
}
