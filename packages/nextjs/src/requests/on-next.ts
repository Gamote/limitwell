import { type Advice, CLIENT_CLOSED_REQUEST, type Framework, isResponse } from "@limitwell/http";
import type { NextRequest } from "next/server.js";
import { readAddress, readAddressSource } from "../callers/address.js";
import type { NextExchange } from "./next-exchange.js";

const advice: Advice = {
  byAddress:
    '(request) => addressKey(request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "")',
  byUser: "async () => (await auth()).user.id",
  failed: (status) => `(response) => response.status === ${status}`,
  refuse: '(refused, request) => new Response("Later", { status: 429 })',
  send: 'return new Response("Later", { status: 429 })',
  costNeedsMore:
    "If it needs the body, read that in the handler, and call `limiter.held(request)?.setCost()`",
  describeUnseenEnd: () =>
    "its answer broke off, and nobody could see when the work behind it ended, so its place went 30 seconds later. End the work when `limiter.held(request)?.signal` aborts",
};

/** What the shared part leaves to Next.js. As the reply it gets the exchange, since a handler has none. */
export const onNext: Omit<Framework, "routeName"> = {
  advice,
  readAddress: (request) => readAddress(request as NextRequest),
  readAddressSource: (request) => readAddressSource(request as NextRequest),
  isNotFound: () => false,
  setHeader: (reply, name, value) => (reply as NextExchange).showHeader(name, value),
  send: (reply, { status, type, body }) => {
    const exchange = reply as NextExchange;
    // Next.js shows a sentence of the server only when it comes as this, with nothing behind it.
    const [text, contentType] = exchange.isForAction
      ? [String(body["message"] ?? body["detail"]), "text/plain"]
      : [JSON.stringify(body), type];
    exchange.setResponse(new Response(text, { status, headers: { "content-type": contentType } }));
  },
  takeAnswer: (reply, returned) => {
    if (!isResponse(returned)) return false;
    (reply as NextExchange).setResponse(returned);
    return true;
  },
  sendsWhatHandlersGive: false,
  // Only for a caller who has left. Nobody reads it, but the log of the app sees a status.
  fail: (reply) =>
    (reply as NextExchange).setResponse(new Response(null, { status: CLIENT_CLOSED_REQUEST })),
};
