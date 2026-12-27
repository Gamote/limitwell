import type { Framework, NameCaller } from "@limitwell/http";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ip } from "../callers/ip.js";

/** What the shared part leaves to Fastify. It gets the requests and replies back that Fastify has given out. */
export const onFastify: Framework = {
  routeName: (request) => {
    const { method, routeOptions } = request as FastifyRequest;
    return `${method} ${routeOptions.url ?? "(no route)"}`;
  },
  ip: ip as NameCaller,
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
