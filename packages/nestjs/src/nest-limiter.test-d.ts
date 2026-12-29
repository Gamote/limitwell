import { HeaderStyle } from "@limitwell/http";
import { type DynamicModule, HttpException } from "@nestjs/common";
import type { Request, Response } from "express";
import type { FastifyRequest } from "fastify";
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
import { expectTypeOf } from "vitest";
import { beforeHandler } from "./callers/before-handler.js";
import type { NestRequest } from "./callers/nest-request.js";
import { nestLimiter } from "./nest-limiter.js";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  byPlan: rate({ free: 100, paid: 1000 }, { minutes: 1 }),
  open: concurrency(10),
  signIns: failures(5, { minutes: 15 }),
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});
const withoutFailures = defineLimits({ perUser: rate(100, { minutes: 1 }) });
declare const maybe: { id: string } | undefined;
const byAddress = (request: Pick<NestRequest, "ip">) => addressKey(request.ip);

const { LimiterModule, Limit, SkipLimits, held } = nestLimiter(limits, {
  failed: (_request, response) => response.statusCode === 401,
});

// What is demanded of an app that counts failures.
nestLimiter(withoutFailures);
nestLimiter(withoutFailures, { headers: [HeaderStyle.X_RATELIMIT], problemDetails: true });
// @ts-expect-error Expected 2 arguments, but got 1
nestLimiter(limits);
// @ts-expect-error Property 'failed' is missing
nestLimiter(limits, {});
// @ts-expect-error '"DRAFT_3"' is not assignable
nestLimiter(withoutFailures, { headers: "DRAFT_3" });

// Which limits hold for all routes, and whom they count.
expectTypeOf(LimiterModule.forRoot({ perUser: byAddress })).toEqualTypeOf<DynamicModule>();
LimiterModule.forRoot();
LimiterModule.forRoot({ perUser: () => everyone, open: () => skip });
// @ts-expect-error 'logn' does not exist
LimiterModule.forRoot({ logn: byAddress });
// @ts-expect-error Type 'undefined' is not assignable to type 'Everyone | Skip | CallerId'
LimiterModule.forRoot({ perUser: () => maybe?.id });

// The same at a route.
Limit({ perUser: byAddress, open: byAddress, byPlan: () => ({ id: 42, plan: "paid" }) });
Limit({ perUser: () => everyone, open: () => skip, signIns: () => maybe?.id ?? skip });
// @ts-expect-error There is no limit called "logn"
Limit({ perUser: byAddress, logn: byAddress });
// @ts-expect-error Type 'undefined' is not assignable to type 'Everyone | Skip | CallerId'
Limit({ perUser: () => maybe?.id });
// @ts-expect-error Type 'string' is not assignable to type 'CallerWithPlan<"free" | "paid"> | Skip'
Limit({ byPlan: byAddress });
// @ts-expect-error Name at least one limit, or leave @Limit() out
Limit({});
/** While nothing is written yet, an editor offers the names of the limits, and nothing else. */
type Offered = keyof Parameters<typeof Limit<Record<never, never>>>[0];
expectTypeOf<Extract<Offered, string>>().toEqualTypeOf<
  "perUser" | "byPlan" | "open" | "signIns" | "tokens"
>();

// The request of any platform, and what the app itself knows of it.
interface SignedIn extends Request {
  user: { id: string };
}
Limit({ perUser: ({ headers }) => String(headers?.["x-api-key"]) });
Limit({ perUser: ({ user }: { user: { id: string } }) => user.id });
Limit({ perUser: ({ user }: { user?: { id: string } }) => user?.id ?? skip });
Limit({ perUser: (request: SignedIn) => request.user.id });
Limit({ perUser: (request: FastifyRequest) => String(request.id) });
Limit({ perUser: beforeHandler((request: SignedIn) => request.user.id) });
Limit({ perUser: beforeHandler(byAddress), open: beforeHandler(() => skip) });
// @ts-expect-error 'request.user' is of type 'unknown'
Limit({ perUser: (request) => request.user.id });
// @ts-expect-error Property 'usr' does not exist
Limit({ perUser: (request) => request.usr });

// What a request costs.
Limit({ tokens: byAddress }, { cost: { tokens: 5 }, runWhenCallerLeft: true });
Limit({ tokens: byAddress }, { cost: ({ body }: Request) => ({ tokens: `${body}`.length }) });
Limit(
  { tokens: byAddress },
  { cost: (request: { body: { size: number } }) => ({ tokens: request.body.size }) },
);
Limit({}, { cost: { tokens: 5 } });
// @ts-expect-error 'tokenz' does not exist
Limit({ tokens: byAddress }, { cost: { tokenz: 5 } });
// @ts-expect-error Type '{ tokens: number; }' is not assignable to type 'undefined'
nestLimiter(withoutFailures).Limit({ perUser: byAddress }, { cost: { tokens: 5 } });

@SkipLimits()
@Limit({ perUser: byAddress })
export class Routes {
  @SkipLimits()
  @Limit({ open: byAddress })
  @Limit({ perUser: byAddress })
  route(request: Request) {
    const holds = held(request);
    type Name = "perUser" | "byPlan" | "open" | "signIns" | "tokens";
    expectTypeOf(holds).toEqualTypeOf<Held<Name, "tokens"> | undefined>();
    holds?.setCost({ tokens: 5 });
    // @ts-expect-error 'tokenz' does not exist
    holds?.setCost({ tokenz: 5 });
  }
}

// What `refuse` is told, and how it answers.
nestLimiter(withoutFailures, {
  refuse: (refused) => {
    expectTypeOf(refused.limit).toEqualTypeOf<"perUser" | undefined>();
    expectTypeOf(refused.reason).toEqualTypeOf<Reason>();
    throw new HttpException("no", 429);
  },
});
nestLimiter(withoutFailures, {
  refuse: async (_refused, _request, response: Response) => response.sendStatus(429),
});
