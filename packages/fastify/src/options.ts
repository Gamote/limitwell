import type { HeadersOption } from "@limitwell/http";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { HasFailures, LimitMap, Refused } from "limitwell";

type FailedOption<L extends LimitMap> =
  HasFailures<L, keyof L> extends true
    ? {
        /**
         * Was this request a failure? Asked once, when the answer is out. For a sign-in: `reply.statusCode === 401`. Not
         * every 400: invalid JSON is no guess. Answers at once, not with a promise.
         *
         * Not asked about a caller who left before anybody answered: that counts as a failure, or leaving early would be a
         * way to guess. So does an error in place of your answer after the caller left, on a route that names the limit
         * itself, as a sign-in should. The lost connection is no such error, even where Fastify reports it as one behind an
         * answer that came too late: `failed` then finds the status of your answer, although your log may show another.
         */
        failed: (request: FastifyRequest, reply: FastifyReply) => boolean;
      }
    : { failed?: never };

export type FastifyOptions<L extends LimitMap> = FailedOption<L> &
  HeadersOption & {
    /**
     * Writes the refusal. Default: 429 for a caller over a limit, 413 for a request that is larger than its limit, 403
     * where the limit is 0, 400 for a cost that can't be used, 503 when the store is down or the process closes;
     * Fastify's own error body with `limit` and `reason` added; and `Retry-After` when a time is known. A caller who
     * left gets nothing. When it returns without having sent anything, the default answer is sent. To what it sends,
     * only the `headers` that you switched on are added: for `Retry-After` there is `refused.retryAfterSeconds`. An error
     * goes to the error handler of the app.
     */
    refuse?: (
      refused: Refused<keyof L & string>,
      request: FastifyRequest,
      reply: FastifyReply,
    ) => void | Promise<void>;
    /**
     * Writes a refusal in the standard format for errors, RFC 9457, with `limit` and `reason` added. Not when `refuse`
     * answers. Default: false, Fastify's own error body.
     */
    problemDetails?: boolean;
  };
