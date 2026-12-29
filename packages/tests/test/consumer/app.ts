// An app that uses the packages as they are published. `scripts/check-package.ts` compiles and runs it.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { type ExpressLimiterOptions, expressLimiter } from "@limitwell/express";
import {
  beforeHandler,
  type FastifyLimiterOptions,
  fastifyLimiter,
  HeaderStyle,
} from "@limitwell/fastify";
import { type PrometheusOptions, prometheus } from "@limitwell/metrics-prometheus";
import { type NestLimiterOptions, type NestRequest, nestLimiter } from "@limitwell/nestjs";
import { Controller, Get, Module, Query, Req, UnauthorizedException } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Registry } from "@prometheus-io/client";
import express from "express";
import fastify from "fastify";
import {
  addressKey,
  Burst,
  concurrency,
  defineLimits,
  Every,
  everyone,
  failures,
  memory,
  type Observer,
  OverLimit,
  parseRate,
  quota,
  rate,
  type Store,
  StoreDown,
  skip,
} from "limitwell";
import { adapterOf } from "limitwell/adapter";
import { storeSuite } from "limitwell/store-suite";

interface Team {
  readonly id: string;
  readonly seats: number;
}

const codes: string[] = [];
const outcomes: string[] = [];
const observer: Observer = {
  decision: ({ limits }) => void outcomes.push(...limits.map(({ outcome }) => outcome)),
};

/** Somebody else's store, which only has to keep to the contract. */
const store: Store = memory();

// Exported, so that the declarations of this app have to name every type behind them.
export const limits = defineLimits(
  {
    perUser: rate({ free: 2, paid: 100 }, { minutes: 1 }, { whenStoreDown: StoreDown.ALLOW }),
    perTeam: rate((team: Team) => team.seats * 10, { hours: 1 }, { fallback: 10 }),
    tokens: rate(1000, { minutes: 1 }, { counts: "tokens", burst: Burst.WHOLE_LIMIT }),
    fromSettings: parseRate("5/15 minutes", { overLimit: OverLimit.LOG_ONLY }),
    open: concurrency(1, { overLimit: { waitUpTo: { seconds: 5 } } }),
    signIns: failures(3, { minutes: 15 }, { block: { for: { hours: 1 }, upTo: { days: 1 } } }),
    money: quota(500, Every.MONTH, { counts: "cents", timeZone: "Europe/Berlin" }),
  },
  { name: "app", store, observe: [observer], log: ({ code }) => void codes.push(code) },
);

export const askForUser = (id: string) => limits.take({ perUser: { id, plan: "free" } });
export const signIn = (address: string, password: string) =>
  limits.run({ signIns: addressKey(address) }, async () => password === "right", {
    failed: (right) => !right,
  });
export const holdModel = (team: Team) =>
  limits.hold({ perTeam: team, open: team.id, tokens: team.id }, { cost: { tokens: 500 } });
export const adapter = adapterOf(limits);

for (const isAllowed of [true, true, false]) assert.equal((await askForUser("ada")).ok, isAllowed);
const refused = await askForUser("ada");
assert.ok(!refused.ok && refused.reason === "OVER_LIMIT" && refused.limit === "perUser");
assert.equal(await limits.reset({ perUser: { id: "ada", plan: "free" } }), true);

for (let i = 0; i < 3; i++) assert.equal((await signIn("203.0.113.7", "wrong")).ok, true);
assert.equal((await signIn("::ffff:203.0.113.7", "right")).ok, false);

{
  const held = await holdModel({ id: "team", seats: 5 });
  assert.ok(held.ok);
  await using work = held;
  work.setCost({ tokens: 20 });
}
const state = await limits.inspect({ tokens: "team", open: "team" });
assert.deepEqual([state.tokens?.left, state.open?.left], [980, 1]);

const paid = await limits.take({ money: "team" }, { cost: { cents: 499.5 } });
assert.equal(paid.limits.money?.left, 0);

await limits.pause({ fromSettings: everyone }, { seconds: 1 });
assert.equal((await limits.take({ fromSettings: everyone, perUser: skip })).ok, true);
assert.match(limits.explain(), /^app: 7 limits/);
assert.deepEqual(codes, ["PAUSED", "WOULD_REFUSE"]);
assert.ok(outcomes.includes("REFUSED") && outcomes.includes("SKIPPED"));
await limits.close({ within: { seconds: 1 } });

const attempts = {
  perAddress: rate(10, { minutes: 1 }),
  perEmail: failures(1, { minutes: 15 }),
};
export const options: FastifyLimiterOptions<typeof attempts> = {
  failed: (_request, reply) => reply.statusCode === 401,
  headers: HeaderStyle.DRAFT_12,
};
export const registry = new Registry();
export const chooseRanges = (longest: number): PrometheusOptions["buckets"] => ({
  held: [60, longest],
});
export const chooseMetrics = (): PrometheusOptions => ({ buckets: chooseRanges(7200) });
export const readRanges = () => chooseMetrics().buckets;
export const metrics = prometheus(registry, chooseMetrics());
export const limiter = fastifyLimiter(defineLimits(attempts, { observe: [metrics] }), options);
const readEmail = beforeHandler(({ body }) => (body as { email: string }).email);
export const signInLimits = limiter.route({ perEmail: readEmail });
export const signInRoute = { ...signInLimits, logLevel: "warn" } as const;

const app = fastify();
await app.register(limiter, { perAddress: (request) => addressKey(request.ip) });
app.post("/sign-in", signInLimits, async (request, reply) => {
  assert.equal(limiter.held(request)?.limits.perEmail?.left, 0);
  return reply.code(401).send("no");
});
const statuses: number[] = [];
for (const email of ["ada", "ada", "bob", "bob"])
  statuses.push(
    (await app.inject({ method: "POST", url: "/sign-in", body: { email } })).statusCode,
  );
assert.deepEqual(statuses, [401, 429, 401, 429]);
await app.close();
const page = await registry.metrics();
assert.match(page, /limitwell_refused_total\{.*limit="perEmail".*\} 2/);
assert.match(page, /limitwell_held_seconds_bucket\{le="7200",/);

const attemptsOnExpress = { perEmail: failures(1, { minutes: 15 }) };
export const expressOptions: ExpressLimiterOptions<typeof attemptsOnExpress> = {
  failed: (_req, res) => res.statusCode === 401,
};
export const limiterOnExpress = expressLimiter(defineLimits(attemptsOnExpress), expressOptions);
export const limitEmails = limiterOnExpress({ perEmail: (req) => `${req.query["email"]}` });
const router = express.Router();
router.get("/sign-in", limitEmails, (req, res) => {
  assert.equal(limiterOnExpress.held(req)?.limits.perEmail?.left, 0);
  res.status(401).send("no");
});
const server = express().use(router).listen(0);
const { port } = server.address() as AddressInfo;
const answers: number[] = [];
for (const email of ["ada", "ada", "bob"])
  answers.push((await fetch(`http://127.0.0.1:${port}/sign-in?email=${email}`)).status);
assert.deepEqual(answers, [401, 429, 401]);
server.closeAllConnections();
server.close();

const attemptsOnNest = { perEmail: failures(1, { minutes: 15 }), perCaller: rate(9, { hours: 1 }) };
export const nestOptions: NestLimiterOptions<typeof attemptsOnNest> = {
  failed: (_request, response) => response.statusCode === 401,
};
export const { LimiterModule, Limit, SkipLimits, held } = nestLimiter(
  defineLimits(attemptsOnNest),
  nestOptions,
);
export const byCaller = ({ ip }: NestRequest) => addressKey(ip);
@Controller()
class SignIns {
  @Get("sign-in")
  @Limit({ perEmail: ({ query }: express.Request) => `${query["email"]}` })
  signIn(@Req() request: object, @Query("email") email: string): never {
    assert.equal(held(request)?.limits.perEmail?.left, 0);
    throw new UnauthorizedException(email);
  }
  @Get("health")
  @SkipLimits()
  health(@Req() request: object): string {
    return `${held(request) === undefined}`;
  }
}
@Module({ imports: [LimiterModule.forRoot({ perCaller: byCaller })], controllers: [SignIns] })
class AppModule {}
const nest = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
await nest.listen(0, "127.0.0.1");
const found: (number | string)[] = [];
for (const email of ["ada", "ada", "bob"])
  found.push((await fetch(`${await nest.getUrl()}/sign-in?email=${email}`)).status);
found.push(await (await fetch(`${await nest.getUrl()}/health`)).text());
assert.deepEqual(found, [401, 429, 401, "true"]);
await nest.close();

const [firstTest] = storeSuite;
await firstTest?.run(() => ({ stores: [memory()], shared: false }));
