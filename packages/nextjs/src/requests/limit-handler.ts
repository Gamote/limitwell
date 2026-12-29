import {
  allPassed,
  CallersAhead,
  CLIENT_CLOSED_REQUEST,
  holdsPlace,
  isCountedBefore,
  LimitedRequest,
  type Limiter,
  type Mark,
  OpenApp,
  RouteLimits,
} from "@limitwell/http";
import { LimitError } from "limitwell";
import type { NextFetchEvent, NextRequest } from "next/server.js";
import { NextExchange, readThrownAnswer } from "./next-exchange.js";
import { onNext } from "./on-next.js";
import { needRealRequest } from "./real-request.js";

export type Handler = (request: NextRequest, context: unknown) => unknown;

/** Next.js says nothing when it stops. Whoever waits then is refused by `limits.close()`. */
const app = new OpenApp();

const NO_END_IN_PROXY =
  "`proxy.ts` never learns when a route has ended, so it can't limit slow work or failed attempts. Name this limit at the route: export const POST = limiter({ … }, async (request) => { … })";

/** Without a handler it is one for `proxy.ts`, which lets the request go on. */
export function limitHandler(
  { adapter, options }: Omit<Limiter, "framework">,
  mark: Mark,
  handler?: Handler,
): Handler {
  const ahead = new CallersAhead(mark.callers, (error) => readThrownAnswer(error) !== undefined);
  const route = new RouteLimits(adapter, {}, [{ ...mark, callers: ahead.callers }]);
  const needsEnd = route.all.some(holdsPlace);
  if (handler === undefined && needsEnd) throw new LimitError(NO_END_IN_PROXY);
  route.reportUncounted();
  let routeName = "";
  const limiter: Limiter = {
    adapter,
    options,
    framework: { ...onNext, routeName: () => routeName },
  };

  async function pass(
    request: NextRequest,
    context: unknown,
    exchange: NextExchange,
  ): Promise<void> {
    const before = allPassed.get(request);
    const limited = new LimitedRequest({
      limiter,
      request,
      reply: exchange,
      exchange,
      route,
      app,
      isCounted: before && isCountedBefore(request, adapter, route),
    });
    const mayGoOn = limited.arrive();
    // Later, or it would find itself among those that have counted.
    allPassed.set(request, { limited, before });
    if (mayGoOn !== true && !(await mayGoOn)) return;
    const answer = ahead.readAnswer(request);
    if (handler === undefined && answer === undefined) return;
    await limited.handle(async () => {
      try {
        if (answer !== undefined) throw answer;
        exchange.setResponse(await handler?.(request, context));
        if (needsEnd) exchange.expectBody();
      } catch (error) {
        exchange.setThrown(error);
        throw error;
      }
    });
  }

  return async function limitwell(request, context) {
    needRealRequest(request);
    const isProxy = handler === undefined || isEvent(context);
    if (isProxy && needsEnd) throw new LimitError(NO_END_IN_PROXY);
    routeName ||= isProxy ? "proxy.ts" : await nameRoute(request, context);
    const asked = ahead.ask(request);
    if (asked !== undefined) await asked;
    const exchange = new NextExchange(request);
    try {
      await pass(request, context, exchange);
    } catch (error) {
      await exchange.finish();
      if (exchange.hasStoppedInTime(error))
        return new Response(null, { status: CLIENT_CLOSED_REQUEST });
      throw error;
    }
    return exchange.finish();
  };
}

type Params = Readonly<Record<string, string | readonly string[] | undefined>>;

/** Such as `GET /things/[id]`. What stands there in the address may be a secret, and the name comes into the log. */
async function nameRoute({ method, url }: NextRequest, context: unknown): Promise<string> {
  const params = await (context as { readonly params?: Promise<Params> } | undefined)?.params;
  const names = new Map<string, string>();
  for (const [name, given] of Object.entries(params ?? {}))
    for (const value of [given ?? []].flat())
      names.set(value, `[${name}]`).set(encodeURIComponent(value), `[${name}]`);
  const path = new URL(url).pathname.split("/").map((part) => names.get(part) ?? part);
  return `${method} ${path.join("/")}`;
}

/** Next.js gives this to `proxy.ts`, and the parameters of its address to a route. */
function isEvent(context: unknown): context is NextFetchEvent {
  return typeof (context as Partial<NextFetchEvent> | undefined)?.waitUntil === "function";
}
