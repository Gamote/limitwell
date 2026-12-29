import { markBeforeHandler } from "@limitwell/http";
import type { CanActivate } from "@nestjs/common";
import type { OfRequest } from "./nest-request.js";

/**
 * Marks a function that needs what is known only behind the limits, such as the user whom a {@link CanActivate} of the
 * route finds. Its limit is asked right before the handler. When you forget it and a caller has another name by then,
 * that is reported.
 *
 * With a limit on open work, all open work of the request is asked then. With a limit on failures, check the password
 * in the handler: when a guard refuses it, the limit has not been asked yet, and that is reported.
 */
export function beforeHandler<Answer>(fn: OfRequest<Answer>): OfRequest<Answer> {
  return markBeforeHandler(fn);
}
