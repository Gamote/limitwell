import { HeaderStyle } from "@limitwell/http";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { hc } from "hono/client";
import { validator } from "hono/validator";
import {
  addressKey,
  concurrency,
  defineLimits,
  everyone,
  failures,
  type Held,
  Reason,
  rate,
  skip,
} from "limitwell";
import { expectTypeOf } from "vitest";
import { honoLimiter } from "./hono-limiter.js";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  byPlan: rate({ free: 100, paid: 1000 }, { minutes: 1 }),
  open: concurrency(10),
  signIns: failures(5, { minutes: 15 }),
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});
const withoutFailures = defineLimits({ perUser: rate(100, { minutes: 1 }) });
declare const maybe: { id: string } | undefined;
const byAddress = (c: Context) => addressKey(c.req.header("x-real-ip") ?? "");

const limiter = honoLimiter(limits, { failed: (c) => c.res.status === 401 });

// What is demanded of an app that counts failures.
honoLimiter(withoutFailures);
honoLimiter(withoutFailures, { headers: [HeaderStyle.X_RATELIMIT], problemDetails: true });
// @ts-expect-error Expected 2 arguments, but got 1
honoLimiter(limits);
// @ts-expect-error Property 'failed' is missing
honoLimiter(limits, {});
// @ts-expect-error '"DRAFT_3"' is not assignable
honoLimiter(withoutFailures, { headers: "DRAFT_3" });

// Which limits hold, and whom they count.
limiter({ perUser: byAddress, open: byAddress, byPlan: () => ({ id: 42, plan: "paid" }) });
limiter({ perUser: () => everyone, open: () => skip, signIns: () => maybe?.id ?? skip });
limiter({ perUser: (c) => c.req.param("id") ?? skip });
// @ts-expect-error There is no limit called "logn"
limiter({ perUser: byAddress, logn: byAddress });
// @ts-expect-error Type 'undefined' is not assignable to type 'Everyone | Skip | CallerId'
limiter({ perUser: () => maybe?.id });
// @ts-expect-error Type 'Promise<string>' is not assignable to type 'Everyone | Skip | CallerId'
limiter({ perUser: async () => "ada" });
// @ts-expect-error Type 'string' is not assignable to type 'CallerWithPlan<"free" | "paid"> | Skip'
limiter({ byPlan: byAddress });
// @ts-expect-error Name at least one limit, or leave limiter() out
limiter({});
// @ts-expect-error Name at least one limit, or leave limiter() out
limiter(maybe ? { perUser: byAddress } : {});
/** While nothing is written yet, an editor offers the names of the limits, and nothing else. */
type Offered = keyof Parameters<typeof limiter<Record<never, never>>>[0];
expectTypeOf<Extract<Offered, string>>().toEqualTypeOf<
  "perUser" | "byPlan" | "open" | "signIns" | "tokens"
>();

// What a request costs.
limiter({ tokens: byAddress }, { cost: { tokens: 5 }, runWhenCallerLeft: true });
limiter({ tokens: byAddress }, { cost: (c) => ({ tokens: c.req.valid("json").length }) });
// @ts-expect-error 'tokenz' does not exist
limiter({ tokens: byAddress }, { cost: { tokenz: 5 } });
// @ts-expect-error Type 'Promise<{ tokens: number; }>' has no properties in common
limiter({ tokens: byAddress }, { cost: async () => ({ tokens: 5 }) });
// @ts-expect-error Type '{ tokens: number; }' is not assignable to type 'undefined'
honoLimiter(withoutFailures)({ perUser: byAddress }, { cost: { tokens: 5 } });

// It stands wherever Hono takes a middleware.
const mark = limiter({ perUser: byAddress });
expectTypeOf(mark).toEqualTypeOf<MiddlewareHandler>();
const app = new Hono();
app.use(mark);
app.use("/api/*", mark, limiter({ open: byAddress }));
app.on(["GET", "POST"], "/both", mark, (c) => c.text("ok"));
app.route("/more", new Hono().use(mark));

// An app with variables of its own names their type, and keeps it in the handler beside the limiter.
interface AppEnv {
  Variables: { user: { id: string } };
}
const byUser = (c: Context<AppEnv>) => c.get("user").id;
const signedIn = new Hono<AppEnv>()
  .use(limiter({ perUser: byUser, signIns: byAddress }))
  .get("/users/:id", limiter({ perUser: byUser }), (c) => {
    expectTypeOf(c.req.param("id")).toEqualTypeOf<string>();
    expectTypeOf(c.get("user")).toEqualTypeOf<{ id: string }>();
    return c.json({ id: c.req.param("id") });
  })
  .post(
    "/ask",
    validator("json", (body: { prompt: string }) => body),
    limiter({ tokens: byUser }, { cost: (c) => ({ tokens: c.req.valid("json").prompt.length }) }),
    (c) => {
      expectTypeOf(c.req.valid("json")).toEqualTypeOf<{ prompt: string }>();
      return c.json({ is: "ok" });
    },
  );
const client = hc<typeof signedIn>("/");
expectTypeOf(client.users[":id"].$get).parameter(0).toExtend<{ param: { id: string } }>();

// What the handler and `refuse` are told.
app.get("/held", mark, (c) => {
  const held = limiter.held(c);
  type Name = "perUser" | "byPlan" | "open" | "signIns" | "tokens";
  expectTypeOf(held).toEqualTypeOf<Held<Name, "tokens"> | undefined>();
  held?.setCost({ tokens: 5 });
  // @ts-expect-error 'tokenz' does not exist
  held?.setCost({ tokenz: 5 });
  // @ts-expect-error missing the following properties
  limiter.held(c.req);
  return c.text("ok");
});
honoLimiter(withoutFailures, {
  refuse: (refused, c) => {
    expectTypeOf(refused.limit).toEqualTypeOf<"perUser" | undefined>();
    expectTypeOf(refused.reason).toEqualTypeOf<Reason>();
    return c.text("no", 429);
  },
});
honoLimiter(withoutFailures, { refuse: async (_refused, c) => c.json({ no: true }, 429) });
honoLimiter(withoutFailures, { refuse: () => new Response("no", { status: 429 }) });
honoLimiter(withoutFailures, {
  refuse: ({ reason }, c) => (reason === Reason.OVER_LIMIT ? c.text("no", 429) : undefined),
});
// @ts-expect-error Type 'string' is not assignable to type
honoLimiter(withoutFailures, { refuse: () => "no" });
