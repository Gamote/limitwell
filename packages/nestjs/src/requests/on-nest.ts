import {
  type Advice,
  type Exchange,
  type Framework,
  type LimitedRequest,
  type MayGoOn,
  type Refusal,
  RequestField,
  STREAM_BROKE_OFF,
  UnsentResponse,
  wrapMethod,
} from "@limitwell/http";
import { HttpException } from "@nestjs/common";
import { readAddress, readAddressSource } from "../callers/address.js";
import { findRaw } from "./nest-exchange.js";

export const advice: Advice = {
  byAddress: "(request) => addressKey(request.ip)",
  byUser: "(request) => request.user.id",
  failed: (status) => `(request, response) => response.statusCode === ${status}`,
  refuse: '(refused) => { throw new HttpException("Later", 429) }',
  send: 'throw new HttpException("Later", 429)',
  costNeedsMore:
    "If it needs a file that an interceptor reads, write beforeHandler((request) => ...)",
  signInFirst:
    "Provide its guard as APP_GUARD in your AppModule, or in a module above LimiterModule.forRoot(), and without Scope.REQUEST, which makes it the last of all. If it has to stand at a route, name the user there, with @Limit() and beforeHandler((request) => ...), and let the limits for all routes count by address",
  limitFirst: "Let the guard that checks the password stand at its route, with @UseGuards()",
  describeUnseenEnd: ({ isOfStream, callerLeft }) => {
    if (isOfStream) return STREAM_BROKE_OFF;
    if (callerLeft)
      return "its caller left, and nobody answered, so its place went 30 seconds later. Let the handler throw when `held(request).signal` stops the work";
    return "an interceptor gave up on its handler, as `timeout()` does, and nobody could see when the work ended, so its place went 30 seconds later. Stop the work itself after that time, such as with `AbortSignal.timeout(5000)`";
  },
};

/** What a refused request is told. An exception carries it, so that the exception filters of the app see it. */
const allRefusals = new RequestField<Refusal>("limitwell.refusal");

/** What the shared part leaves to NestJS. It gets the requests and responses back that the platform below has given out. */
export function describeNest(routeName: string): Framework {
  return {
    advice,
    routeName: () => routeName,
    readAddress,
    readAddressSource,
    isNotFound: () => false,
    setHeader,
    send: (reply, refusal) => {
      if (refusal.type.startsWith("application/problem")) setType(reply, refusal);
      allRefusals.set(reply, refusal);
    },
    // Whoever asked throws the error that a caller who has left gets.
    fail: () => undefined,
    sendsWhatHandlersGive: true,
  };
}

/**
 * Only when this body is sent, since an exception filter may send another one. And NestJS 11 takes any other type than
 * JSON back on Express, with a line in the log for each answer.
 */
function setType(reply: object, { type, body }: Refusal): void {
  const response = reply as Record<"json" | "send", (sent: unknown) => unknown>;
  const name = "json" in response ? "json" : "send";
  response[name] = wrapMethod(response[name], (send) => (sent) => {
    if (sent === body) setHeader(reply, "content-type", type);
    return Reflect.apply(send, reply, [sent]);
  });
}

interface WithHeaders {
  setHeader(name: string, value: string | number): void;
  removeHeader(name: string): void;
  /** Of Fastify, which writes the headers of the response only at its end. */
  header?(name: string, value: string | number): void;
}

export function setHeader(reply: object, name: string, value?: string | number): void {
  const { headersSent } = findRaw(reply);
  if (headersSent) return;
  const response = reply as WithHeaders;
  if (value === undefined) response.removeHeader(name);
  else if ("raw" in reply) response.header?.(name, value);
  else response.setHeader(name, value);
}

/** Of nginx, for a client that closed the connection before its answer. HTTP itself has no status for this. */
const CLIENT_CLOSED_REQUEST = 499;

export function makeCallerLeftException(): HttpException {
  return new HttpException("The caller has left", CLIENT_CLOSED_REQUEST);
}

/**
 * What the app is told of an error in a handler. NestJS writes each error with its trace into the log, and a caller who
 * leaves isn't one. It leaves an exception out.
 */
export function describeError(error: unknown, { callerLeft }: Pick<Exchange, "callerLeft">) {
  return callerLeft && isFromSignal(error) ? makeCallerLeftException() : error;
}

/** `fetch` throws the reason of the signal, and Node an error of its own. */
function isFromSignal(error: unknown): boolean {
  const { name, statusCode } = Object(error);
  return name === "AbortError" || statusCode === CLIENT_CLOSED_REQUEST;
}

/** What NestJS gets from a guard: it goes on, or an exception says why not. */
export type MayRun = true | Promise<true>;

export function throwUnless(mayGoOn: MayGoOn, limited: LimitedRequest): MayRun {
  if (mayGoOn === true) return true;
  if (mayGoOn === false) return stop(limited);
  return mayGoOn.then((may) => may || stop(limited));
}

function stop({ reply, exchange }: LimitedRequest): Promise<never> {
  const refusal = allRefusals.get(reply);
  if (refusal !== undefined) throw new HttpException(refusal.body, refusal.status);
  if (!exchange.wasRefused) throw makeCallerLeftException();
  // `refuse` has written into an answer that is never sent.
  if (reply instanceof UnsentResponse) throw new HttpException("Too Many Requests", 429);
  // `refuse` has answered. NestJS would answer once more to whatever it gets now.
  return new Promise(() => undefined);
}
