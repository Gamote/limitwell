import type { Allowed, Refused } from "limitwell";
import type { Policy, RateState } from "limitwell/adapter";
import { wrapMethod } from "../node/wrap-method.js";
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
  /** By the name as the header knows it, which doesn't tell large letters from small ones. */
  readonly #policies = new Map<string, Policy>();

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
    for (const policy of asked) this.#addPolicy(policy);
    const all = [...this.#policies.values()];
    this.#show(DRAFT_12_HEADERS.ALLOWED, describeAllowed(all) || undefined);
    const left = answer.ok
      ? describeLeft(all)
      : describeLeft(
          asked.filter(({ name }) => name === answer.limit),
          answer,
        );
    this.#show(DRAFT_12_HEADERS.LEFT, left || undefined);
  }

  /** A client that sees how little is left might not follow a redirect. The draft asks servers for this. */
  hideFromRedirect(status: number): void {
    if (this.#policies.size === 0 || status < 300 || status > 399) return;
    for (const header of Object.values(DRAFT_12_HEADERS)) this.#show(header);
  }

  /** A header names each limit once. When it has counted two callers of a request, the one with less left matters. */
  #addPolicy(policy: Policy): void {
    const name = policy.name.toLowerCase();
    const known = this.#policies.get(name)?.left ?? Number.POSITIVE_INFINITY;
    if ((policy.left ?? Number.POSITIVE_INFINITY) <= known) this.#policies.set(name, policy);
  }

  #show(header: string, value?: string | number): void {
    this.#framework.setHeader(this.#reply, header, value);
  }
}

type WriteHead = (status: number, ...more: unknown[]) => unknown;

const areHidden = new RequestField<object>("limitwell.redirects");

/** A client that sees how little is left might not follow a redirect. For a framework whose answers no hook sees. */
export function hideFromRedirects(request: object, response: { writeHead: unknown }): void {
  if (areHidden.get(request) !== undefined) return;
  areHidden.set(request, response);
  response.writeHead = wrapMethod(
    response.writeHead as WriteHead,
    (writeHead) =>
      (status, ...more) => {
        allShown.get(request)?.hideFromRedirect(status);
        return Reflect.apply(writeHead, response, [status, ...more]);
      },
  );
}
