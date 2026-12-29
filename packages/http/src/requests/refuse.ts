import { NoticeCode, type Refused } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import { describeProblem, describeRefusal } from "../refusals/refusal.js";
import { STATUS_CODES } from "../refusals/status-codes.js";
import type { Surroundings } from "./surroundings.js";

/** Answers with a refusal: the one of the app, or else ours, since without any answer the request would hang for ever. */
export async function refuse(
  { limiter, request, reply, exchange }: Surroundings,
  refused: Refused,
): Promise<void> {
  const { adapter, options, framework } = limiter;
  exchange.closeRefusedUpgrade();
  if (options.refuse !== undefined) {
    const hasAnswered = exchange.watchAnswers();
    const given = await askApp(() => options.refuse?.(refused, request, reply));
    if (hasAnswered() || exchange.isTakenOver) return;
    if (framework.takeAnswer?.(reply, given)) return;
    if (given !== undefined)
      adapter.notice({
        code: NoticeCode.NOT_USED,
        message: `\`refuse\` returned an answer and didn't send it, so callers get the default one. Write ${framework.advice.send} in it`,
      });
  }
  const answer = describeRefusal(refused, findRefusing(adapter, refused.limit));
  const { status, retryAfter, sentence, about } = answer;
  if (retryAfter !== undefined) framework.setHeader(reply, "retry-after", retryAfter);
  framework.send(
    reply,
    options.usesProblemDetails
      ? { status, type: "application/problem+json", body: describeProblem(answer) }
      : {
          status,
          type: "application/json; charset=utf-8",
          body: { statusCode: status, error: STATUS_CODES[status], message: sentence, ...about },
        },
  );
}

/** Given no error, or a word such as "route", some frameworks go on to a handler. */
async function askApp(refuse: () => unknown): Promise<unknown> {
  try {
    return await refuse();
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error("`refuse` threw something that is no error", { cause: error });
  }
}

function findRefusing(adapter: Adapter, limit: string | undefined) {
  if (limit === undefined) return undefined;
  const kind = adapter.kinds.get(limit);
  return kind && { kind, countsUnit: adapter.unit(limit) !== undefined };
}
