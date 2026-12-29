import { markBeforeHandler } from "@limitwell/http";
import type { FastifyRequest } from "fastify";

/**
 * Marks a function that reads the body, or needs a hook that runs after this limiter's, such as the sign-in of a route.
 * Its limit is asked right before the handler. When you forget it and a caller has another name by then, that is
 * reported. The body has no type here, so cast it inside: `(request.body as { email: string }).email`.
 *
 * With a limit on open work, all open work of the request is asked then. With a limit on failures, check the password
 * in the handler: when a hook refuses it, the limit has not been asked yet, and that is reported.
 */
export function beforeHandler<Answer>(
  fn: (request: FastifyRequest) => Answer,
): (request: FastifyRequest) => Answer {
  return markBeforeHandler(fn);
}
