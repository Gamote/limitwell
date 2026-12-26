import type { Allowed, Refused } from "limitwell";
import type { Policy, RateState } from "limitwell/adapter";
import { DRAFT_12_HEADERS, describeAllowed, describeLeft } from "../refusals/draft-12.js";
import { describeRate, X_RATELIMIT_HEADERS } from "../refusals/x-ratelimit.js";
import type { Framework } from "./framework.js";
import { RequestField } from "./request-field.js";

/** Absent when no header says anything. All limiters of an app share them, since a header has one place. */
export const allShown = new RequestField<ShownLimits>("limitwell.shown");

/** What the headers of an answer say. */
export class ShownLimits {
  readonly #framework: Framework;
  readonly #reply: object;
  /** The part that is left at the rate which is shown. */
  #part = Number.POSITIVE_INFINITY;
  readonly #policies: Policy[] = [];

  constructor(framework: Framework, reply: object) {
    this.#framework = framework;
    this.#reply = reply;
  }

  /** Shows the rate or the quota that is closest to its end, or the one that refused. */
  showClosestRate(answer: Allowed<string> | Refused, rate: RateState | undefined): void {
    if (rate === undefined) {
      // Another limit that has room left would contradict the refusal.
      if (!answer.ok) for (const header of X_RATELIMIT_HEADERS) this.#show(header);
      return;
    }
    const part = rate.left / rate.size;
    if (answer.ok && part >= this.#part) return;
    this.#part = part;
    const headers = describeRate(rate);
    for (const header of X_RATELIMIT_HEADERS) this.#show(header, headers[header]);
  }

  /** Shows every rate and quota that was asked so far. Beside a refusal only the one that refused says what is left. */
  showEveryLimit(answer: Allowed<string> | Refused, asked: readonly Policy[]): void {
    this.#policies.push(...asked);
    this.#show(DRAFT_12_HEADERS.ALLOWED, describeAllowed(this.#policies) || undefined);
    const left = answer.ok
      ? describeLeft(this.#policies)
      : describeLeft(
          asked.filter(({ name }) => name === answer.limit),
          answer,
        );
    this.#show(DRAFT_12_HEADERS.LEFT, left || undefined);
  }

  /** A client that sees how little is left might not follow a redirect. The draft asks servers for this. */
  hideFromRedirect(status: number): void {
    if (this.#policies.length === 0 || status < 300 || status > 399) return;
    for (const header of Object.values(DRAFT_12_HEADERS)) this.#show(header);
  }

  #show(header: string, value?: string | number): void {
    this.#framework.setHeader(this.#reply, header, value);
  }
}
