import { expectTypeOf } from "vitest";
import { addressKey } from "../callers/address-key.js";
import { everyone, skip } from "../limits/caller.js";
import { Every } from "../limits/choices.js";
import { concurrency } from "../limits/concurrency.js";
import { failures } from "../limits/failures.js";
import { quota } from "../limits/quota.js";
import { rate } from "../limits/rate.js";
import type { Reason, States } from "../reports/answer.js";
import { adapterOf } from "./adapter-of.js";
import { defineLimits } from "./define-limits.js";
import type { Limits } from "./limits.js";
import type { LimitMap, WhoFrom } from "./who.js";

const limits = defineLimits({
  perUser: rate(100, { minutes: 1 }),
  byPlan: rate({ free: 100, paid: 1000 }, { minutes: 1 }),
  open: concurrency(10),
  signIns: failures(5, { minutes: 15 }),
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
  month: quota({ free: 100, paid: 1000 }, Every.MONTH),
  money: quota(500, Every.DAY, { counts: "cents" }),
});
const bySetting = defineLimits({ size: rate(() => 5, { minutes: 1 }, { fallback: 60 }) });
interface Customer {
  readonly id: string;
  readonly paidSince: Date;
}
const begins = (who: Customer) => who.paidSince;
const byDay = defineLimits({
  one: quota(100, Every.MONTH, { begins }),
  plans: quota({ free: 100, paid: 1000 }, Every.MONTH, { begins }),
  size: quota((team: { id: string; most: number }) => team.most, Every.YEAR, {
    begins,
    fallback: 5,
  }),
  all: quota(100, Every.YEAR, { begins: () => "2026-04-01" }),
  known: quota({ free: 100, paid: 1000 }, Every.MONTH, { begins: (who) => who.plan }),
});
declare const customer: Customer;
declare const maybe: { id: string } | undefined;
declare const chosen: "perUser" | "byPlan";

// Which callers a limit takes.
void limits.take({ perUser: "42", byPlan: { id: 42, plan: "paid" } });
void limits.take({ perUser: everyone });
void limits.take({ perUser: maybe?.id ?? skip });
void limits.take({ perUser: maybe ? maybe.id : everyone, byPlan: skip });
void limits.take(maybe ? { perUser: maybe.id } : { byPlan: { id: "42", plan: "free" } });
void limits.reset({ perUser: addressKey("203.0.113.7") });
void bySetting.take({ size: "42" });
void limits.take({ perUser: "42" }, { signal: AbortSignal.timeout(5000) });
void limits.take({ month: { id: "42", plan: "free" }, perUser: "42" });
void limits.reset({ month: { id: "42", plan: "free" }, signIns: "42" });

// Beside its size a quota can ask for the day on which it begins.
void byDay.take({ one: customer, plans: { ...customer, plan: "free" }, all: "42" });
void byDay.take({ size: { ...customer, most: 5 } });
// @ts-expect-error 'string' is not assignable to type
void byDay.take({ one: "42" });
// @ts-expect-error Property 'paidSince' is missing
void byDay.take({ plans: { id: "42", plan: "free" } });
// @ts-expect-error Property 'plan' is missing
void byDay.take({ plans: customer });
// @ts-expect-error Property 'most' is missing
void byDay.take({ size: customer });
// @ts-expect-error 'nonsense' does not exist
void byDay.take({ all: { nonsense: 1 } });

// @ts-expect-error There is no limit called "perUsr"
void limits.take({ perUsr: "42" });
// @ts-expect-error There is no limit called "perUsr"
void limits.take(maybe ? { perUsr: "42" } : { perUser: "42" });
// @ts-expect-error The caller for "perUser" may be undefined. Name a caller, or write skip
void limits.take({ perUser: maybe?.id });
// @ts-expect-error '"gold"' is not assignable to type '"free" | "paid"'
void limits.take({ byPlan: { id: "42", plan: "gold" } });
// @ts-expect-error 'string' is not assignable to type
void limits.take({ byPlan: "42" });
// @ts-expect-error 'string' is not assignable to type
void limits.take({ month: "42" });
// @ts-expect-error 'anything' does not exist in type 'Everyone | Skip'
void bySetting.take({ size: { anything: 1 } });
// @ts-expect-error Write the name of the limit out. One that is chosen while the program runs can't be checked
void limits.take({ [chosen]: "42" });

// A question names a limit, whatever a condition chooses.
// @ts-expect-error Name at least one limit, or write skip as its caller
void limits.take({});
// @ts-expect-error Name at least one limit, or write skip as its caller
void limits.take(maybe ? { perUser: maybe.id } : {});
// @ts-expect-error Name at least one limit, or write skip as its caller
void limits.run(maybe ? {} : { perUser: "42" }, () => undefined);
// @ts-expect-error Name at least one limit, or write skip as its caller
void limits.hold({});
// @ts-expect-error Name at least one limit, or write skip as its caller
void limits.pause({}, { seconds: 30 });
// @ts-expect-error Name at least one limit, or write skip as its caller
void limits.reset({});
void limits.take(maybe ? { perUser: maybe.id } : { perUser: skip });
declare const optional: { readonly perUser?: string };
// @ts-expect-error The caller for "perUser" may be undefined
void limits.take(optional);
/** While nothing is written yet, an editor offers the names of the limits, and nothing else. */
type Offered = keyof Parameters<typeof limits.take<Record<never, never>>>[0];
expectTypeOf<Extract<Offered, string>>().toEqualTypeOf<
  "perUser" | "byPlan" | "tokens" | "month" | "money"
>();
expectTypeOf(limits.inspect({})).resolves.toEqualTypeOf<States<never>>();

// Which function a kind of limit can be asked with.
// @ts-expect-error "open" counts until the work has ended, so it can't be taken. Use run(), or hold()
void limits.take({ open: "42" });
// @ts-expect-error "signIns" counts until the work has ended, so it can't be taken. Use run(), or hold()
void limits.take({ signIns: "42" });
// @ts-expect-error "open" counts work that runs, and forgetting it wouldn't end it
void limits.reset({ open: "42" });
// @ts-expect-error "open" is not a rate, so it can't be paused
void limits.pause({ open: everyone }, { seconds: 30 });
// @ts-expect-error "money" is not a rate, so it can't be paused
void limits.pause({ money: "42" }, { seconds: 30 });

// A cost is asked for where a limit counts in a unit, and nowhere else.
void limits.take({ tokens: "42" }, { cost: { tokens: 5 } });
void limits.run({ tokens: "42" }, (held) => held.setCost({ tokens: 0 }), { cost: { tokens: 1 } });
void limits.take({ money: "42" }, { cost: { cents: 5 } });
// @ts-expect-error Expected 2 arguments, but got 1
void limits.take({ money: "42" });
// @ts-expect-error Expected 2 arguments, but got 1
void limits.take({ tokens: "42" });
// @ts-expect-error 'tokenz' does not exist
void limits.take({ tokens: "42" }, { cost: { tokenz: 5 } });
// @ts-expect-error is not assignable to type 'undefined'
void limits.take({ perUser: "42" }, { cost: { tokens: 5 } });
// @ts-expect-error Type 'number' is not assignable to type
void limits.take({ tokens: "42" }, { cost: 5 });

// Whoever counts failures has to say what a failure is.
void limits.run({ signIns: "42" }, async () => true, { failed: (right) => !right });
void limits.run({ signIns: "42" }, async () => ({ user: "ada" }), {
  failed: (found, error) => {
    expectTypeOf(found).toEqualTypeOf<{ user: string } | undefined>();
    return error === undefined && found?.user !== "ada";
  },
});
// @ts-expect-error 'found' is possibly 'undefined'
void limits.run({ signIns: "42" }, async () => ({ user: "" }), { failed: (found) => !found.user });
// Work that answers `undefined` for a failure keeps the type of what it finds.
declare const findUser: () => Promise<{ id: string } | undefined>;
const signedIn = await limits.run({ signIns: "42" }, () => findUser(), {
  failed: (user) => user === undefined,
});
if (signedIn.ok) expectTypeOf(signedIn.value).toEqualTypeOf<{ id: string } | undefined>();
// @ts-expect-error Expected 3 arguments, but got 2
void limits.run({ signIns: "42" }, async () => true);

// What comes back.
const taken = await limits.take({ perUser: "42" });
expectTypeOf(taken.limits.perUser).not.toBeAny();
if (!taken.ok) {
  expectTypeOf(taken.reason).toEqualTypeOf<Reason>();
  expectTypeOf(taken.limit).toEqualTypeOf<"perUser" | undefined>();
}
const done = await limits.run({ open: "42", perUser: "42" }, async () => 7);
if (done.ok) expectTypeOf(done.value).toEqualTypeOf<number>();
expectTypeOf(await limits.reset({ perUser: "42" })).toEqualTypeOf<boolean>();

// Held work has to be looked at before it can end by itself, and a limit on failures wants to know how it ended.
const held = await limits.hold({ open: "42" });
if (held.ok) {
  await using work = held;
  work.setCost({});
  await work.end();
}
const attempt = await limits.hold({ open: "42", signIns: "42" });
if (attempt.ok) await attempt.end({ failed: true });
// @ts-expect-error Expected 1 arguments, but got 0
if (attempt.ok) await attempt.end();
{
  // @ts-expect-error 'await using' declaration must be
  await using forgotten = await limits.hold({ open: "42" });
  void forgotten;
}

// Whose requests a shared line counts.
const perUser = rate(100, { minutes: 1 });
const waitUpTo = { seconds: 15 };
void defineLimits({
  perUser,
  model: concurrency(20, { overLimit: { waitUpTo, takeTurns: true, callerFrom: "perUser" } }),
  tokens: rate(5, { days: 1 }, { counts: "tokens", overLimit: { waitUpTo, callerFrom: "model" } }),
  signIns: failures(5, { days: 1 }, { overLimit: { waitUpTo, callerFrom: "perUser" } }),
});
void defineLimits({
  perUser,
  // @ts-expect-error "perUsr">' is not assignable to type 'Limit & NamesCallerFrom<"model" | "perUser">'
  model: concurrency(20, { overLimit: { waitUpTo, callerFrom: "perUsr" } }),
});

// Limits that are read from a configuration have names that no compiler knows.
const configured = defineLimits(Object.fromEntries([["mails", rate(5, { minutes: 1 })]]));
void configured.take({ mails: "42" });

// Callers whose type nobody knows, or only whoever calls the function around the question.
type Untyped = ReturnType<typeof JSON.parse>;
declare const anybody: Readonly<Record<string, Untyped>>;
void configured.take(anybody);
declare const loose: { readonly perUser?: Untyped };
void limits.take(loose);
void (<Id extends string>(name: string, id: Id) => configured.take({ [name]: id }));
void (<Id extends string>(who: Readonly<Record<string, Id>>) => configured.take(who));

// Only a package for a framework needs the adapter, so no app is offered it.
// @ts-expect-error Property 'adapter' does not exist
void limits.adapter;
void adapterOf(limits);
void adapterOf(configured);
// @ts-expect-error 'perUser' does not exist in type 'Limits<LimitMap>'
void adapterOf({ perUser: rate(5, { minutes: 1 }) });

// Who is counted, as a function of what a framework gives.
declare function register<L extends LimitMap>(of: Limits<L>, who: WhoFrom<L, { ip: string }>): void;
register(limits, { perUser: ({ ip }) => ip, byPlan: () => skip });
// @ts-expect-error Type 'string' is not assignable to type 'CallerWithPlan<"free" | "paid"> | Skip'
register(limits, { byPlan: ({ ip }) => ip });
