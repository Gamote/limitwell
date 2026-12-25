import type { Who } from "../claims/claim-reader.js";
import type { AskOptions } from "../deciding/decider.js";
import type { Duration } from "../limits/duration.js";
import { LimitError } from "../limits/limit-error.js";
import { checkFunction, checkOptions } from "../limits/own-options.js";
import type { PlatformAbortSignal } from "../platform/abort.js";
import type { Allowed, Refused } from "../reports/answer.js";
import { describe } from "../reports/describe.js";
import { NoticeCode } from "../reports/notice.js";
import { CallKind } from "../reports/unread-answers.js";
import { createAdapter } from "./adapter.js";
import { type ExplainedRoute, explain } from "./explain.js";
import { describeHeld, describeOpen } from "./held.js";
import { Limiter } from "./limiter.js";
import { ADAPTER, type Limits } from "./limits.js";
import { type LimitsOptions, readLimits, readLimitsOptions } from "./limits-options.js";
import type { LimitsNaming } from "./who.js";
import { whyNotRunWithoutFailed, whyNotTaken } from "./why-not-asked.js";

const NO_OPTIONS: AskOptions = { cost: undefined, signal: undefined };
const ASK_OPTIONS = ["cost", "signal"] as const;
const RUN_OPTIONS = [...ASK_OPTIONS, "failed"] as const;

type Failed = (value: unknown, error: unknown) => unknown;

interface RunOptions extends AskOptions {
  readonly failed?: Failed;
}

/** Declares the limits of an app. `limits` names each of them; a request names the ones it has to pass, and for whom. */
export function defineLimits<const L extends LimitsNaming<keyof L>>(
  limits: L,
  options?: LimitsOptions,
): Limits<L> {
  const limiter = new Limiter(readLimits(limits), readLimitsOptions(options));
  const routes: ExplainedRoute[] = [];
  const asked: LimitsAtRunTime = {
    take: (who, own) => take(limiter, who, own),
    run: (who, work, own) => run(limiter, who, work, own),
    hold: (who, own) => hold(limiter, who, own),
    pause: (who, time) => limiter.pause(who, time),
    inspect: (who) => limiter.inspect(who),
    reset: (who) => limiter.reset(who),
    explain: () => explain(limiter, routes),
    close: (options) => limiter.close(options?.within),
  };
  // Not among the others, so that whoever writes an app, or prints the limits, doesn't see it.
  Object.defineProperty(asked, ADAPTER, { value: createAdapter(limiter, routes) });
  // The types of a question say more than a function can check for itself.
  return asked as unknown as Limits<L>;
}

/** The same functions as `Limits`, as they are when the types are gone. */
interface LimitsAtRunTime {
  take(who: Who, options?: AskOptions): Promise<Allowed<string> | Refused>;
  run(who: Who, work: (held: unknown) => unknown, options?: RunOptions): Promise<unknown>;
  hold(who: Who, options?: AskOptions): Promise<unknown>;
  pause(who: Who, time: Duration): Promise<void>;
  inspect(who: Who): Promise<unknown>;
  reset(who: Who): Promise<boolean>;
  explain(): string;
  close(options?: { readonly within?: Duration }): Promise<void>;
}

async function take(
  limiter: Limiter,
  who: Who,
  own: AskOptions | undefined,
): Promise<Allowed<string> | Refused> {
  const { cost, signal } =
    own === undefined ? NO_OPTIONS : checkOptions(own, ASK_OPTIONS, "take()");
  const one = cost === undefined && signal === undefined ? limiter.takeOne(who) : undefined;
  if (one !== undefined) return limiter.unreadAnswers.watch(one, who, CallKind.TAKE);
  checkSignal(signal);
  const asking = limiter.decide(who, { cost, signal, whyNot: whyNotTaken, isFinal: true });
  const { answer } = asking instanceof Promise ? await asking : asking;
  return limiter.unreadAnswers.watch(answer, who, CallKind.TAKE);
}

async function run(
  limiter: Limiter,
  who: Who,
  work: (held: unknown) => unknown,
  own: RunOptions = NO_OPTIONS,
): Promise<unknown> {
  const { cost, signal, failed } = checkOptions(own, RUN_OPTIONS, "run()");
  if (failed !== undefined) checkFunction("failed", failed, "(right) => !right");
  checkFunction("work", work, "() => render()");
  checkSignal(signal);
  const whyNot = failed === undefined ? whyNotRunWithoutFailed : undefined;
  const { answer, work: held } = await limiter.start(who, { cost, signal, whyNot }, () => ({
    signal,
  }));
  if (held === undefined) return limiter.unreadAnswers.watch(answer, who, CallKind.RUN);
  // Behind `async`, work that throws at once is work that rejects.
  const running = (async () => work(describeHeld(held, answer)))();
  const [outcome] = await Promise.allSettled([running]);
  const isFailure = hasFailed(limiter, failed, outcome);
  if (failed !== undefined) limiter.missedFailures.note(held.charge.parts, outcome, isFailure);
  await held.end(isFailure);
  if (outcome.status === "rejected") throw outcome.reason;
  return { ok: true, value: outcome.value, limits: answer.limits };
}

async function hold(limiter: Limiter, who: Who, own: AskOptions = NO_OPTIONS): Promise<unknown> {
  const { cost, signal } = checkOptions(own, ASK_OPTIONS, "hold()");
  checkSignal(signal);
  const { answer, work: held } = await limiter.start(who, { cost, signal }, () => ({ signal }));
  if (held === undefined) return limiter.unreadAnswers.watch(answer, who, CallKind.HOLD);
  return describeOpen(held, answer);
}

/** Before anything is asked: a store may have counted already when somebody listens to the signal. */
function checkSignal(signal: unknown): void {
  if (signal === undefined || signal === null) return;
  if (typeof (signal as Partial<PlatformAbortSignal>).addEventListener === "function") return;
  throw new LimitError(
    `\`signal\` is ${describe(signal)}, and no signal. Pass one, such as { signal: request.signal }`,
  );
}

/**
 * When nobody can say how it ended, an attempt has failed. Otherwise a mistake in `failed` would let everybody guess. Work
 * that threw nothing at all has an error made for it, so that there is one whenever it threw.
 */
function hasFailed(
  { notices }: Limiter,
  failed: Failed | undefined,
  outcome: PromiseSettledResult<unknown>,
): boolean {
  if (failed === undefined) return true;
  let error: unknown;
  try {
    const answer =
      outcome.status === "fulfilled"
        ? failed(outcome.value, undefined)
        : failed(undefined, outcome.reason ?? new Error(`The work threw ${outcome.reason}`));
    if (typeof answer === "boolean") return answer;
    error = new Error(`It answered ${describe(answer)}, which is neither true nor false`);
  } catch (thrown) {
    error = thrown;
  }
  notices.tell(
    {
      code: NoticeCode.CALLBACK_FAILED,
      topic: "failed",
      message: "`failed` didn't say whether the work has failed, so it counts as failed",
    },
    { error },
  );
  return true;
}
