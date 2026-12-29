import { type Advice, type Framework, STREAM_BROKE_OFF } from "@limitwell/http";
import type { FastifyReply, FastifyRequest } from "fastify";
import { readAddress, readAddressSource } from "../callers/address.js";

const advice: Advice = {
  failed: (status) => `(request, reply) => reply.statusCode === ${status}`,
  refuse: '(refused, request, reply) => reply.code(429).send("Later")',
  send: "reply.send(...)",
  bodyFirst: "write beforeHandler((request) => ...)",
  signInFirst: "Register the limiter after the sign-in, or write beforeHandler((request) => ...)",
  limitFirst:
    "Register the limiter before the hook that checks the password. A limit that needs its user is then marked with beforeHandler",
  describeUnseenEnd: ({ isRouteUnknown, isOfStream, callerLeft }) => {
    if (isRouteUnknown)
      return "it was added before the limiter, so its place goes when the answer is out. Register the limiter above the route";
    if (isOfStream && !callerLeft)
      return "its answer was a stream that was never sent, as when an `onSend` hook fails or replaces it, and nobody could see when the work behind it ended, so its place went 30 seconds later. Send the stream that does the work, such as `Readable.from(rows())`, and close it in such a hook: `payload.destroy()`";
    if (isOfStream) return STREAM_BROKE_OFF;
    return "its caller left, and nobody could see when its work ended, so its place went at the latest 30 seconds later. Let the handler return a promise that ends with the work, also when something else sends the answer: `await work; return reply`";
  },
};

/** What the shared part leaves to Fastify. It gets the requests and replies back that Fastify has given out. */
export const onFastify: Framework = {
  advice,
  routeName: (request) => {
    const { method, routeOptions } = request as FastifyRequest;
    return `${method} ${routeOptions.url ?? "(no route)"}`;
  },
  readAddress: (request) => readAddress(request as FastifyRequest),
  readAddressSource: (request) => readAddressSource(request as FastifyRequest),
  proxySetting: {
    name: "trustProxy",
    example: 'fastify({ trustProxy: "10.0.0.5" })',
    hopwalk: "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/fastify.md",
  },
  isNotFound: (request) => (request as FastifyRequest).is404,
  setHeader: (reply, name, value) => {
    if (value === undefined) (reply as FastifyReply).removeHeader(name);
    else (reply as FastifyReply).header(name, value);
  },
  // As text, like Fastify's own errors: no hook wraps it, and no schema of the app turns it into a 500.
  send: (reply, { status, type, body }) => {
    (reply as FastifyReply).code(status).type(type).send(body);
  },
  fail: (reply, error) => {
    (reply as FastifyReply).send(error);
  },
  sendsWhatHandlersGive: true,
};
