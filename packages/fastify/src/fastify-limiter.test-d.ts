import { HeaderStyle } from "@limitwell/http";
import type { FastifyRequest, FastifyTypeProvider } from "fastify";
import fastify from "fastify";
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
import { fastifyLimiter } from "./fastify-limiter.js";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  byPlan: rate({ free: 100, paid: 1000 }, { minutes: 1 }),
  open: concurrency(10),
  signIns: failures(5, { minutes: 15 }),
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});
const withoutFailures = defineLimits({ perUser: rate(100, { minutes: 1 }) });
declare const maybe: { id: string } | undefined;
const byAddress = (request: Pick<FastifyRequest, "ip">) => addressKey(request.ip);

const limiter = fastifyLimiter(limits, { failed: (_request, reply) => reply.statusCode === 401 });
const app = fastify();

// What is demanded of an app that counts failures.
fastifyLimiter(withoutFailures);
fastifyLimiter(withoutFailures, { headers: true });
fastifyLimiter(withoutFailures, { headers: [HeaderStyle.X_RATELIMIT], problemDetails: true });
// @ts-expect-error Expected 2 arguments, but got 1
fastifyLimiter(limits);
// @ts-expect-error Property 'failed' is missing
fastifyLimiter(limits, {});
// @ts-expect-error '"DRAFT_3"' is not assignable
fastifyLimiter(withoutFailures, { headers: "DRAFT_3" });

// Which limits hold, and whom they count.
app.register(limiter, {
  perUser: byAddress,
  open: byAddress,
  byPlan: () => ({ id: 42, plan: "paid" }),
});
app.register(limiter);
limiter.route({ perUser: () => everyone, open: () => skip, signIns: () => maybe?.id ?? skip });
limiter.route({ byPlan: beforeHandler(({ ip: id }) => (id === "" ? skip : { id, plan: "free" })) });
limiter.route({ perUser: beforeHandler(({ body }) => (body as { email: string }).email) });
// @ts-expect-error 'perUsr' does not exist
app.register(limiter, { perUsr: byAddress });
// @ts-expect-error 'logn' does not exist
limiter.route({ logn: byAddress });
// @ts-expect-error Type 'undefined' is not assignable to type 'Everyone | Skip | CallerId'
limiter.route({ perUser: () => maybe?.id });
// @ts-expect-error Type 'string' is not assignable to type 'CallerWithPlan<"free" | "paid"> | Skip'
limiter.route({ byPlan: byAddress });
// @ts-expect-error Type 'string' is not assignable to type 'CallerWithPlan<"free" | "paid"> | Skip'
limiter.route({ byPlan: beforeHandler((request) => request.ip) });

// A route names a limit, whatever a condition chooses, or it says something about the limits that hold for all routes.
declare const byName: Record<string, typeof byAddress>;
limiter.route(maybe ? { open: byAddress } : { perUser: (request) => request.hostname });
limiter.route(byName);
limiter.route(Object.fromEntries([["perUser", byAddress]]));
limiter.route({ perUser: byAddress, [process.env["LIMIT"] ?? "open"]: byAddress });
limiter.route({ perUser: byAddress }, maybe && { runWhenCallerLeft: true });
// @ts-expect-error Name at least one limit, or leave limiter.route() out
limiter.route({});
// @ts-expect-error Name at least one limit, or leave limiter.route() out
limiter.route(maybe ? {} : { perUser: byAddress });
// @ts-expect-error Name at least one limit, or leave limiter.route() out
limiter.route(maybe ? { perUser: (request) => request.hostname } : {});
// @ts-expect-error There is no limit called "logn"
limiter.route({ perUser: byAddress, logn: byAddress });
// @ts-expect-error There is no limit called "logn"
limiter.route(maybe ? { perUser: byAddress } : { logn: byAddress });
const misspelled = { logn: byAddress };
// @ts-expect-error has no properties in common with
limiter.route(misspelled);
// @ts-expect-error has no properties in common with
limiter.route(limiter.skip);
/** While nothing is written yet, an editor offers the names of the limits, and nothing else. */
type Offered = keyof Parameters<typeof limiter.route<Record<never, never>>>[0];
expectTypeOf<Extract<Offered, string>>().toEqualTypeOf<
  "perUser" | "byPlan" | "open" | "signIns" | "tokens"
>();

// What a route costs.
limiter.route({}, { cost: { tokens: 5 }, runWhenCallerLeft: true });
limiter.route({}, { runWhenCallerLeft: process.env["ALWAYS"] === "1" });
limiter.route(
  { tokens: byAddress },
  { cost: beforeHandler(({ body }) => ({ tokens: `${body}`.length })) },
);
// @ts-expect-error 'tokenz' does not exist
limiter.route({}, { cost: { tokenz: 5 } });
// @ts-expect-error Type '{ tokens: number; }' is not assignable to type 'undefined'
fastifyLimiter(withoutFailures).route({ perUser: byAddress }, { cost: { tokens: 5 } });

// The mark goes with every other option of a route.
const mark = limiter.route({ perUser: byAddress });
app.get("/", mark, async (request) => request.id);
app.get("/none", { ...limiter.skip, config: {} }, async () => 1);
app.get(
  "/both",
  { config: { rawBody: true }, ...mark, ...limiter.skip, schema: {} },
  async () => 1,
);
app.route({ method: ["PUT", "PATCH"], url: "/full", ...mark, handler: async () => 1 });
app.post<{ Body: { email: string } }>("/typed", mark, async ({ body }) => {
  expectTypeOf(body.email).toEqualTypeOf<string>();
});

// What the handler and `refuse` are told.
app.get("/held", mark, async (request) => {
  const held = limiter.held(request);
  type Name = "perUser" | "byPlan" | "open" | "signIns" | "tokens";
  expectTypeOf(held).toEqualTypeOf<Held<Name, "tokens"> | undefined>();
  held?.setCost({ tokens: 5 });
  // @ts-expect-error missing the following properties
  limiter.held(request.raw);
  // @ts-expect-error 'tokenz' does not exist
  held?.setCost({ tokenz: 5 });
});
fastifyLimiter(withoutFailures, {
  refuse: (refused, _request, reply) => {
    expectTypeOf(refused.limit).toEqualTypeOf<"perUser" | undefined>();
    expectTypeOf(refused.reason).toEqualTypeOf<Reason>();
    void reply.code(429).send("no");
  },
});

// Apps of other kinds than the usual one.
const overHttp2 = fastify({ http2: true });
overHttp2.register(limiter, { perUser: byAddress });
overHttp2.get("/", mark, async (request) => [limiter.held(request), byAddress(request)]);

interface Provider extends FastifyTypeProvider {
  readonly validator: this["schema"] extends { readonly gives: infer Value } ? Value : unknown;
}
const withProvider = fastify().withTypeProvider<Provider>();
withProvider.register(limiter, { perUser: byAddress });
withProvider.post(
  "/",
  { ...mark, schema: { body: { gives: {} as { email: string } } } },
  async ({ body }) => {
    expectTypeOf(body.email).toEqualTypeOf<string>();
  },
);
withProvider.get("/held", mark, async (request) => [limiter.held(request), byAddress(request)]);

// Limits whose names are known only while the app runs.
const configured = defineLimits(Object.fromEntries([["mails", rate(5, { minutes: 1 })]]));
app.register(fastifyLimiter(configured), { mails: byAddress });
fastifyLimiter(configured).route({ mails: byAddress });
// @ts-expect-error Name at least one limit, or leave limiter.route() out
fastifyLimiter(configured).route({});
