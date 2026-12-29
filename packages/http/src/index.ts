/**
 * What the packages for web frameworks share. It is built into each of them and never published, so nothing here is a
 * promise to an app but for the types and the constant that a package hands on under its own name.
 */
export { markBeforeHandler } from "./callers/before-handler.js";
export { type Callers, checkCallers } from "./callers/callers.js";
export { CallersAhead } from "./callers/callers-ahead.js";
export {
  type AddressSource,
  BODY_SENT_ON,
  type ProxySetting,
} from "./callers/watch-address.js";
export { wasReset } from "./node/connection.js";
export { tellAnsweredBeforeBody } from "./node/http2.js";
export { NodeExchange } from "./node/node-exchange.js";
export { bringsBody } from "./node/request.js";
export { isStream } from "./node/sent-streams.js";
export { StatusExchange } from "./node/status-exchange.js";
export { PartExchange, UnsentResponse } from "./node/unsent-response.js";
export { watchCalls, wrapMethod } from "./node/wrap-method.js";
export { refuseSameNames } from "./refusals/draft-12.js";
export { CLIENT_CLOSED_REQUEST, isCallerLeftError } from "./requests/caller-left-error.js";
export { describeAllHeld } from "./requests/describe-all-held.js";
export {
  type Advice,
  type Framework,
  type Refusal,
  STREAM_BROKE_OFF,
} from "./requests/framework.js";
export { hasFailed } from "./requests/has-failed.js";
export { LimitedRequest, type MayGoOn } from "./requests/limited-request.js";
export type { Limiter } from "./requests/limiter.js";
export { belongsInLog } from "./requests/log-errors.js";
export { OpenApp } from "./requests/open-app.js";
export {
  checkOptions,
  findAdapter,
  HeaderStyle,
  type LimiterOptions,
} from "./requests/options.js";
export { allPassed, isCountedBefore, listPassed } from "./requests/passed.js";
export { RequestField } from "./requests/request-field.js";
export { allShown, hideFromRedirects } from "./requests/shown-limits.js";
export { reportUnlimitedFailure } from "./requests/unlimited-failure.js";
export { type Mark, makeEmptyError, readMark } from "./routes/marks.js";
export { holdsPlace, isAttempt, type RouteLimit, RouteLimits } from "./routes/route-limits.js";
export type { CheckRoute, CostOption } from "./routes/route-options.js";
export { findUnusedLimits, type UnusedLimits } from "./routes/unused-limits.js";
export type { Exchange } from "./web/exchange.js";
export { isResponse } from "./web/is-response.js";
export { isSpent, WebExchange } from "./web/web-exchange.js";
