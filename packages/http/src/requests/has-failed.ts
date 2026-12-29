import { NoticeCode } from "limitwell";
import type { Limiter } from "./limiter.js";

/** Was the request a failure, as `failed` of the app sees it? */
export function hasFailed(
  { adapter, options, framework }: Limiter,
  request: object,
  reply: object,
): boolean {
  const report = (what: string, error?: unknown) =>
    adapter.notice({
      code: NoticeCode.CALLBACK_FAILED,
      message: `${what}, so the request counts as a failure. Let it answer at once, not with a promise: \`${framework.advice.failed(401)}\``,
      ...(error === undefined ? {} : { error }),
    });
  try {
    const verdict = options.failed(request, reply);
    if (typeof verdict === "boolean") return verdict;
    // From a function written with `async` by mistake: its rejection would end the process.
    if (verdict instanceof Promise) verdict.catch(() => undefined);
    report("`failed` answered neither true nor false");
  } catch (error) {
    report("`failed` threw", error);
  }
  return true;
}
