import { HeaderStyle } from "@limitwell/http";
import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import express4 from "express-4";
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
import { expressLimiter } from "./express-limiter.js";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  byPlan: rate({ free: 100, paid: 1000 }, { minutes: 1 }),
  open: concurrency(10),
  signIns: failures(5, { minutes: 15 }),
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});
const withoutFailures = defineLimits({ perUser: rate(100, { minutes: 1 }) });
declare const maybe: { id: string } | undefined;
const byAddress = (req: Pick<Request, "ip">) => addressKey(req.ip);

const limiter = expressLimiter(limits, { failed: (_req, res) => res.statusCode === 401 });
const app = express();

// What is demanded of an app that counts failures.
expressLimiter(withoutFailures);
expressLimiter(withoutFailures, { headers: [HeaderStyle.X_RATELIMIT], problemDetails: true });
// @ts-expect-error Expected 2 arguments, but got 1
expressLimiter(limits);
// @ts-expect-error Property 'failed' is missing
expressLimiter(limits, {});
// @ts-expect-error '"DRAFT_3"' is not assignable
expressLimiter(withoutFailures, { headers: "DRAFT_3" });

// Which limits hold, and whom they count.
limiter({ perUser: byAddress, open: byAddress, byPlan: () => ({ id: 42, plan: "paid" }) });
limiter({ perUser: () => everyone, open: () => skip, signIns: () => maybe?.id ?? skip });
limiter({ perUser: ({ body }) => (body as { email: string }).email });
// @ts-expect-error There is no limit called "logn"
limiter({ perUser: byAddress, logn: byAddress });
// @ts-expect-error Type 'undefined' is not assignable to type 'Everyone | Skip | CallerId'
limiter({ perUser: () => maybe?.id });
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
limiter({ tokens: byAddress }, { cost: ({ body }) => ({ tokens: `${body}`.length }) });
// @ts-expect-error 'tokenz' does not exist
limiter({ tokens: byAddress }, { cost: { tokenz: 5 } });
// @ts-expect-error Type '{ tokens: number; }' is not assignable to type 'undefined'
expressLimiter(withoutFailures)({ perUser: byAddress }, { cost: { tokens: 5 } });

// It stands wherever Express takes a middleware, and takes no types away from the handler beside it.
const mark = limiter({ perUser: byAddress });
app.use(mark);
app.use("/api", mark, limiter({ open: byAddress }));
app
  .route("/both")
  .all(mark)
  .get(mark, (_req, res) => void res.send("ok"));
express.Router().use(mark).get("/", mark);
const all: RequestHandler[] = [mark];
app.get("/list", all);
app.get("/users/:id", mark, (req, res) => {
  expectTypeOf(req.params.id).toEqualTypeOf<string>();
  res.send(req.params.id);
});
interface SignedIn extends Request {
  user: { id: string };
}
app.get("/me", mark, (req: Request, res: Response, _next: NextFunction) => {
  res.send(limiter.held(req as SignedIn) === undefined);
});

// Express 4 has types of its own.
const older = express4();
older.use(mark);
older.get("/users/:id", mark, (req, res) => {
  expectTypeOf(req.params.id).toEqualTypeOf<string>();
  res.send(limiter.held(req) === undefined);
});
express4.Router().post("/", mark, limiter({ open: byAddress }));

// What the handler and `refuse` are told.
app.get("/held", mark, (req, res) => {
  const held = limiter.held(req);
  type Name = "perUser" | "byPlan" | "open" | "signIns" | "tokens";
  expectTypeOf(held).toEqualTypeOf<Held<Name, "tokens"> | undefined>();
  held?.setCost({ tokens: 5 });
  // @ts-expect-error 'tokenz' does not exist
  held?.setCost({ tokenz: 5 });
  // @ts-expect-error missing the following properties
  limiter.held(res);
});
expressLimiter(withoutFailures, {
  refuse: (refused, _req, res) => {
    expectTypeOf(refused.limit).toEqualTypeOf<"perUser" | undefined>();
    expectTypeOf(refused.reason).toEqualTypeOf<Reason>();
    res.status(429).send("no");
  },
});
expressLimiter(withoutFailures, { refuse: (_refused, _req, res) => res.status(429).send("no") });
expressLimiter(withoutFailures, { refuse: async (_refused, _req, res) => res.sendStatus(429) });
