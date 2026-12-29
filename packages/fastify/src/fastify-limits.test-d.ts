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
import { fastifyLimits } from "./fastify-limits.js";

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

const protect = fastifyLimits(limits, { failed: (_request, reply) => reply.statusCode === 401 });
const app = fastify();

// What is demanded of an app that counts failures.
fastifyLimits(withoutFailures);
fastifyLimits(withoutFailures, { headers: true });
fastifyLimits(withoutFailures, { headers: [HeaderStyle.X_RATELIMIT], problemDetails: true });
// @ts-expect-error Expected 2 arguments, but got 1
fastifyLimits(limits);
// @ts-expect-error Property 'failed' is missing
fastifyLimits(limits, {});
// @ts-expect-error '"DRAFT_3"' is not assignable
fastifyLimits(withoutFailures, { headers: "DRAFT_3" });

// Which limits hold, and whom they count.
app.register(protect, {
  perUser: byAddress,
  open: byAddress,
  byPlan: () => ({ id: 42, plan: "paid" }),
});
app.register(protect);
protect.route({ perUser: () => everyone, open: () => skip, signIns: () => maybe?.id ?? skip });
protect.route({ byPlan: beforeHandler(({ ip: id }) => (id === "" ? skip : { id, plan: "free" })) });
protect.route({ perUser: beforeHandler(({ body }) => (body as { email: string }).email) });
// @ts-expect-error 'perUsr' does not exist
app.register(protect, { perUsr: byAddress });
// @ts-expect-error 'logn' does not exist
protect.route({ logn: byAddress });
// @ts-expect-error Type 'undefined' is not assignable to type 'Everyone | Skip | CallerId'
protect.route({ perUser: () => maybe?.id });
// @ts-expect-error Type 'string' is not assignable to type 'CallerWithPlan<"free" | "paid"> | Skip'
protect.route({ byPlan: byAddress });
// @ts-expect-error Type 'string' is not assignable to type 'CallerWithPlan<"free" | "paid"> | Skip'
protect.route({ byPlan: beforeHandler((request) => request.ip) });

// A route names a limit, whatever a condition chooses, or it says something about the limits of the plugin.
declare const byName: Record<string, typeof byAddress>;
protect.route(maybe ? { open: byAddress } : { perUser: (request) => request.hostname });
protect.route(byName);
protect.route(Object.fromEntries([["perUser", byAddress]]));
protect.route({ perUser: byAddress, [process.env["LIMIT"] ?? "open"]: byAddress });
protect.route({ perUser: byAddress }, maybe && { runWhenCallerLeft: true });
// @ts-expect-error Name at least one limit, or leave protect.route() out
protect.route({});
// @ts-expect-error Name at least one limit, or leave protect.route() out
protect.route(maybe ? {} : { perUser: byAddress });
// @ts-expect-error Name at least one limit, or leave protect.route() out
protect.route(maybe ? { perUser: (request) => request.hostname } : {});
// @ts-expect-error There is no limit called "logn"
protect.route({ perUser: byAddress, logn: byAddress });
// @ts-expect-error There is no limit called "logn"
protect.route(maybe ? { perUser: byAddress } : { logn: byAddress });
const misspelled = { logn: byAddress };
// @ts-expect-error has no properties in common with
protect.route(misspelled);
// @ts-expect-error has no properties in common with
protect.route(protect.none);
/** While nothing is written yet, an editor offers the names of the limits, and nothing else. */
type Offered = keyof Parameters<typeof protect.route<Record<never, never>>>[0];
expectTypeOf<Extract<Offered, string>>().toEqualTypeOf<
  "perUser" | "byPlan" | "open" | "signIns" | "tokens"
>();

// What a route costs.
protect.route({}, { cost: { tokens: 5 }, runWhenCallerLeft: true });
protect.route({}, { runWhenCallerLeft: process.env["ALWAYS"] === "1" });
protect.route(
  { tokens: byAddress },
  { cost: beforeHandler(({ body }) => ({ tokens: `${body}`.length })) },
);
// @ts-expect-error 'tokenz' does not exist
protect.route({}, { cost: { tokenz: 5 } });
// @ts-expect-error Type '{ tokens: number; }' is not assignable to type 'undefined'
fastifyLimits(withoutFailures).route({ perUser: byAddress }, { cost: { tokens: 5 } });

// The mark goes with every other option of a route.
const mark = protect.route({ perUser: byAddress });
app.get("/", mark, async (request) => request.id);
app.get("/none", { ...protect.none, config: {} }, async () => 1);
app.get(
  "/both",
  { config: { rawBody: true }, ...mark, ...protect.none, schema: {} },
  async () => 1,
);
app.route({ method: ["PUT", "PATCH"], url: "/full", ...mark, handler: async () => 1 });
app.post<{ Body: { email: string } }>("/typed", mark, async ({ body }) => {
  expectTypeOf(body.email).toEqualTypeOf<string>();
});

// What the handler and `refuse` are told.
app.get("/held", mark, async (request) => {
  const held = protect.held(request);
  type Name = "perUser" | "byPlan" | "open" | "signIns" | "tokens";
  expectTypeOf(held).toEqualTypeOf<Held<Name, "tokens"> | undefined>();
  held?.setCost({ tokens: 5 });
  // @ts-expect-error missing the following properties
  protect.held(request.raw);
  // @ts-expect-error 'tokenz' does not exist
  held?.setCost({ tokenz: 5 });
});
fastifyLimits(withoutFailures, {
  refuse: (refused, _request, reply) => {
    expectTypeOf(refused.limit).toEqualTypeOf<"perUser" | undefined>();
    expectTypeOf(refused.reason).toEqualTypeOf<Reason>();
    void reply.code(429).send("no");
  },
});

// Apps of other kinds than the usual one.
const overHttp2 = fastify({ http2: true });
overHttp2.register(protect, { perUser: byAddress });
overHttp2.get("/", mark, async (request) => [protect.held(request), byAddress(request)]);

interface Provider extends FastifyTypeProvider {
  readonly validator: this["schema"] extends { readonly gives: infer Value } ? Value : unknown;
}
const withProvider = fastify().withTypeProvider<Provider>();
withProvider.register(protect, { perUser: byAddress });
withProvider.post(
  "/",
  { ...mark, schema: { body: { gives: {} as { email: string } } } },
  async ({ body }) => {
    expectTypeOf(body.email).toEqualTypeOf<string>();
  },
);
withProvider.get("/held", mark, async (request) => [protect.held(request), byAddress(request)]);

// Limits whose names are known only while the app runs.
const configured = defineLimits(Object.fromEntries([["mails", rate(5, { minutes: 1 })]]));
app.register(fastifyLimits(configured), { mails: byAddress });
fastifyLimits(configured).route({ mails: byAddress });
// @ts-expect-error Name at least one limit, or leave protect.route() out
fastifyLimits(configured).route({});
