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
import { expressLimits } from "./express-limits.js";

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

const protect = expressLimits(limits, { failed: (_req, res) => res.statusCode === 401 });
const app = express();

// What is demanded of an app that counts failures.
expressLimits(withoutFailures);
expressLimits(withoutFailures, { headers: [HeaderStyle.X_RATELIMIT], problemDetails: true });
// @ts-expect-error Expected 2 arguments, but got 1
expressLimits(limits);
// @ts-expect-error Property 'failed' is missing
expressLimits(limits, {});
// @ts-expect-error '"DRAFT_3"' is not assignable
expressLimits(withoutFailures, { headers: "DRAFT_3" });

// Which limits hold, and whom they count.
protect({ perUser: byAddress, open: byAddress, byPlan: () => ({ id: 42, plan: "paid" }) });
protect({ perUser: () => everyone, open: () => skip, signIns: () => maybe?.id ?? skip });
protect({ perUser: ({ body }) => (body as { email: string }).email });
// @ts-expect-error There is no limit called "logn"
protect({ perUser: byAddress, logn: byAddress });
// @ts-expect-error Type 'undefined' is not assignable to type 'Everyone | Skip | CallerId'
protect({ perUser: () => maybe?.id });
// @ts-expect-error Type 'string' is not assignable to type 'CallerWithPlan<"free" | "paid"> | Skip'
protect({ byPlan: byAddress });
// @ts-expect-error Name at least one limit, or leave protect() out
protect({});
// @ts-expect-error Name at least one limit, or leave protect() out
protect(maybe ? { perUser: byAddress } : {});
/** While nothing is written yet, an editor offers the names of the limits, and nothing else. */
type Offered = keyof Parameters<typeof protect<Record<never, never>>>[0];
expectTypeOf<Extract<Offered, string>>().toEqualTypeOf<
  "perUser" | "byPlan" | "open" | "signIns" | "tokens"
>();

// What a request costs.
protect({ tokens: byAddress }, { cost: { tokens: 5 }, runWhenCallerLeft: true });
protect({ tokens: byAddress }, { cost: ({ body }) => ({ tokens: `${body}`.length }) });
// @ts-expect-error 'tokenz' does not exist
protect({ tokens: byAddress }, { cost: { tokenz: 5 } });
// @ts-expect-error Type '{ tokens: number; }' is not assignable to type 'undefined'
expressLimits(withoutFailures)({ perUser: byAddress }, { cost: { tokens: 5 } });

// It stands wherever Express takes a middleware, and takes no types away from the handler beside it.
const mark = protect({ perUser: byAddress });
app.use(mark);
app.use("/api", mark, protect({ open: byAddress }));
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
  res.send(protect.held(req as SignedIn) === undefined);
});

// Express 4 has types of its own.
const older = express4();
older.use(mark);
older.get("/users/:id", mark, (req, res) => {
  expectTypeOf(req.params.id).toEqualTypeOf<string>();
  res.send(protect.held(req) === undefined);
});
express4.Router().post("/", mark, protect({ open: byAddress }));

// What the handler and `refuse` are told.
app.get("/held", mark, (req, res) => {
  const held = protect.held(req);
  type Name = "perUser" | "byPlan" | "open" | "signIns" | "tokens";
  expectTypeOf(held).toEqualTypeOf<Held<Name, "tokens"> | undefined>();
  held?.setCost({ tokens: 5 });
  // @ts-expect-error 'tokenz' does not exist
  held?.setCost({ tokenz: 5 });
  // @ts-expect-error missing the following properties
  protect.held(res);
});
expressLimits(withoutFailures, {
  refuse: (refused, _req, res) => {
    expectTypeOf(refused.limit).toEqualTypeOf<"perUser" | undefined>();
    expectTypeOf(refused.reason).toEqualTypeOf<Reason>();
    res.status(429).send("no");
  },
});
expressLimits(withoutFailures, { refuse: (_refused, _req, res) => res.status(429).send("no") });
expressLimits(withoutFailures, { refuse: async (_refused, _req, res) => res.sendStatus(429) });
