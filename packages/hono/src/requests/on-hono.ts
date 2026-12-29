import type { Advice, Framework } from "@limitwell/http";
import type { Context } from "hono";
import type { ContentfulStatusCode, ContentlessStatusCode } from "hono/utils/http-status";
import { readAddress, readAddressSource } from "../callers/address.js";
import { findExchange } from "./hono-exchange.js";
import { findThisRoute } from "./this-route.js";

const advice: Advice = {
  byAddress: "(c) => addressKey(getConnInfo(c).remote.address)",
  byUser: '(c) => c.get("user").id',
  failed: (status) => `(c) => c.res.status === ${status}`,
  refuse: '(refused, c) => c.text("Later", 429)',
  send: 'return c.text("Later", 429)',
  costNeedsMore:
    'If it needs the body, put a validator above the limit, and read c.req.valid("json")',
  describeUnseenEnd: () =>
    "its answer broke off, and nobody could see when the work behind it ended, so its place went 30 seconds later. End the work when `limiter.held(c)?.signal` aborts",
};

/** Of nginx, for a client that closed the connection before its answer. HTTP itself has no status for this. */
const CLIENT_CLOSED_REQUEST = 499 as ContentlessStatusCode;

/** What the shared part leaves to Hono. It gets the context back, which is the request and its answer in one. */
export const onHono: Framework = {
  advice,
  routeName: (request) => {
    const c = request as Context;
    return `${c.req.method} ${findThisRoute(c)?.path ?? c.req.path}`;
  },
  readAddress: (request) => readAddress(request as Context),
  readAddressSource: (request) => readAddressSource(request as Context),
  isNotFound: () => false,
  setHeader: (reply, name, value) => findExchange(reply as Context)?.showHeader(name, value),
  send: (reply, { status, type, body }) => {
    const c = reply as Context;
    c.res = c.body(JSON.stringify(body), status as ContentfulStatusCode, { "content-type": type });
  },
  // Not with `instanceof`, since a server may put a class of its own in place of the one that `fetch` gives.
  takeAnswer: (reply, returned) => {
    if (Object.prototype.toString.call(returned) !== "[object Response]") return false;
    (reply as Context).res = returned as Response;
    return true;
  },
  // Only for a caller who has left. Nobody reads it, but other middleware and the log of the app see a status.
  fail: (reply) => {
    const c = reply as Context;
    c.res = c.body(null, CLIENT_CLOSED_REQUEST);
  },
  sendsWhatHandlersGive: false,
};
