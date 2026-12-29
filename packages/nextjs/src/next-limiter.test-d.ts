import { HeaderStyle } from "@limitwell/http";
import {
  addressKey,
  concurrency,
  defineLimits,
  everyone,
  failures,
  type Held,
  type Reason,
  rate,
  skip,
} from "limitwell";
import { type NextFetchEvent, type NextRequest, NextResponse } from "next/server.js";
import { expectTypeOf } from "vitest";
import { nextLimiter } from "./next-limiter.js";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  byPlan: rate({ free: 100, paid: 1000 }, { minutes: 1 }),
  open: concurrency(10),
  signIns: failures(5, { minutes: 15 }),
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});
const withoutFailures = defineLimits({ perUser: rate(100, { minutes: 1 }) });
declare const maybe: { id: string } | undefined;
const byAddress = ({ headers }: { headers: Headers }) => addressKey(headers.get("x-real-ip") ?? "");
const ok = () => new Response("ok");

const limiter = nextLimiter(limits, { failed: (response) => response.status === 401 });

// What is demanded of an app that counts failures.
nextLimiter(withoutFailures);
nextLimiter(withoutFailures, { headers: [HeaderStyle.X_RATELIMIT], problemDetails: true });
// @ts-expect-error Expected 2 arguments, but got 1
nextLimiter(limits);
// @ts-expect-error Property 'failed' is missing
nextLimiter(limits, {});

// Which limits hold, and whom they count. A user is found with `await`.
limiter({ perUser: byAddress, open: byAddress, byPlan: () => ({ id: 42, plan: "paid" }) }, ok);
limiter({ perUser: () => everyone, open: () => skip, signIns: () => maybe?.id ?? skip }, ok);
limiter({ perUser: async (request) => request.cookies.get("user")?.value ?? skip }, ok);
limiter({ byPlan: async () => (maybe ? { id: maybe.id, plan: "free" } : skip) }, ok);
// @ts-expect-error There is no limit called "logn"
limiter({ perUser: byAddress, logn: byAddress }, ok);
// @ts-expect-error Type 'undefined' is not assignable
limiter({ perUser: () => maybe?.id }, ok);
// @ts-expect-error Type 'undefined' is not assignable
limiter({ perUser: async () => maybe?.id }, ok);
// @ts-expect-error Type 'string' is not assignable
limiter({ byPlan: byAddress }, ok);
// @ts-expect-error Name at least one limit, or leave limiter() out
limiter({}, ok);
// @ts-expect-error Name at least one limit, or leave limiter() out
limiter(maybe ? { perUser: byAddress } : {}, ok);
/** While nothing is written yet, an editor offers the names of the limits, and nothing else. */
type Offered = keyof Parameters<typeof limiter<Record<never, never>>>[0];
expectTypeOf<Extract<Offered, string>>().toEqualTypeOf<
  "perUser" | "byPlan" | "open" | "signIns" | "tokens"
>();

// What a request costs.
limiter({ tokens: byAddress }, ok, { cost: { tokens: 5 }, runWhenCallerLeft: true });
limiter({ tokens: byAddress }, ok, { cost: ({ nextUrl }) => ({ tokens: nextUrl.search.length }) });
// @ts-expect-error 'tokenz' does not exist
limiter({ tokens: byAddress }, ok, { cost: { tokenz: 5 } });
// @ts-expect-error Type 'Promise<{ tokens: number; }>' has no properties in common
limiter({ tokens: byAddress }, ok, { cost: async () => ({ tokens: 5 }) });
// @ts-expect-error Type '{ tokens: number; }' is not assignable to type 'undefined'
nextLimiter(withoutFailures)({ perUser: byAddress }, ok, { cost: { tokens: 5 } });
// @ts-expect-error 'cost' does not exist in type '(request: NextRequest, context: unknown) => unknown'
limiter({ tokens: byAddress }, { cost: { tokens: 5 } });

/** What `next build` demands of a route with this parameter. */
interface Route {
  GET?: (
    request: NextRequest,
    context: { params: Promise<{ id: string }> },
    // biome-ignore lint/suspicious/noConfusingVoidType: So Next.js writes it.
  ) => Promise<Response | void> | Response | void;
}
// It stands wherever Next.js takes a handler, and the handler knows what it gets.
const bare = limiter({ perUser: byAddress }, async (request) => {
  expectTypeOf(request).toEqualTypeOf<NextRequest>();
  return Response.json(request.nextUrl.pathname);
});
const withParams = limiter(
  { perUser: byAddress },
  async (_request: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    expectTypeOf((await params).id).toEqualTypeOf<string>();
    // @ts-expect-error Property 'nope' does not exist
    (await params).nope;
    return NextResponse.json({});
  },
);
const ofTheWeb = limiter({ perUser: byAddress }, (request: Request) => new Response(request.body));
for (const GET of [bare, withParams, ofTheWeb]) ({ GET }) satisfies Route;
const withOther = limiter(
  { perUser: byAddress },
  async (_request, { params }: { params: Promise<{ slug: string }> }) =>
    Response.json((await params).slug),
);
// @ts-expect-error Property 'slug' is missing
({ GET: withOther }) satisfies Route;

// And in `proxy.ts`, alone or with code of the app.
const proxy = limiter({ perUser: byAddress });
expectTypeOf(proxy).toEqualTypeOf<(request: NextRequest) => Promise<Response | undefined>>();
const ownProxy = limiter({ perUser: byAddress }, (request, event: NextFetchEvent) => {
  event.waitUntil(Promise.resolve());
  if (request.nextUrl.pathname === "/old") return NextResponse.redirect(new URL("/", request.url));
  return undefined;
});
expectTypeOf(ownProxy).returns.resolves.toEqualTypeOf<Response | NextResponse | undefined>();

// What the handler and `refuse` are told.
limiter({ perUser: byAddress }, (request) => {
  const held = limiter.held(request);
  type Name = "perUser" | "byPlan" | "open" | "signIns" | "tokens";
  expectTypeOf(held).toEqualTypeOf<Held<Name, "tokens"> | undefined>();
  held?.setCost({ tokens: 5 });
  // @ts-expect-error 'tokenz' does not exist
  held?.setCost({ tokenz: 5 });
  // @ts-expect-error Type 'Headers' is missing the following properties from type 'Request'
  limiter.held(request.headers);
  return ok();
});
nextLimiter(withoutFailures, {
  refuse: (refused, request) => {
    expectTypeOf(refused.limit).toEqualTypeOf<"perUser" | undefined>();
    expectTypeOf(refused.reason).toEqualTypeOf<Reason>();
    return NextResponse.rewrite(new URL("/slow-down", request.url), { status: 429 });
  },
});
nextLimiter(withoutFailures, { refuse: async () => new Response("no", { status: 429 }) });
nextLimiter(withoutFailures, { refuse: () => undefined });
// @ts-expect-error Type 'string' is not assignable to type
nextLimiter(withoutFailures, { refuse: () => "no" });
