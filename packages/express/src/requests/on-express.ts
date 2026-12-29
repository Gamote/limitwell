import { type Advice, type Framework, STREAM_BROKE_OFF } from "@limitwell/http";
import type { Request, Response } from "express";
import { readAddress, readAddressSource } from "../callers/address.js";

const advice: Advice = {
  failed: (status) => `(req, res) => res.statusCode === ${status}`,
  refuse: '(refused, req, res) => res.status(429).send("Later")',
  send: "res.send(...)",
  bodyFirst: "put express.json() above the limit",
  describeUnseenEnd: ({ isOfStream }) =>
    isOfStream
      ? STREAM_BROKE_OFF
      : "its caller left, and nobody answered, so its place went 30 seconds later. Hand on the error when `protect.held(req).signal` stops the work, or end the answer: `res.end()`",
};

/** What the shared part leaves to Express. It gets the requests and responses back that Express has given out. */
export const onExpress: Framework = {
  advice,
  // Without what stands in front of a router, since a request has the real address there and not its pattern.
  routeName: (request) => {
    const { method, route } = request as Request;
    return `${method} ${route === undefined ? "(every route)" : route.path}`;
  },
  readAddress: (request) => readAddress(request as Request),
  readAddressSource: (request) => readAddressSource(request as Request),
  proxySetting: {
    name: "trust proxy",
    example: 'app.set("trust proxy", "10.0.0.5")',
    hopwalk: "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/express.md",
  },
  isNotFound: () => false,
  setHeader: (reply, name, value) => {
    const response = reply as Response;
    // An app may call `next()` while its own answer is on the way.
    if (response.headersSent) return;
    if (value === undefined) response.removeHeader(name);
    else response.setHeader(name, value);
  },
  // Not with `send` of Express, which apps and other middleware put functions of their own around.
  send: (reply, { status, type, body }) => {
    const response = reply as Response;
    if (response.headersSent) return;
    response.statusCode = status;
    response.setHeader("content-type", type);
    response.end(body);
  },
  // Only for a caller who has left. Whatever ran before hears that from the connection, and an error would fill the log.
  fail: () => undefined,
  sendsWhatHandlersGive: false,
};
