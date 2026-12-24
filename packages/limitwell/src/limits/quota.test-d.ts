import { Every, OverLimit } from "./choices.js";
import { parseRate } from "./parse-rate.js";
import { quota } from "./quota.js";
import { rate } from "./rate.js";

interface Team {
  readonly id: string;
  readonly perDay: number;
}
interface Customer {
  readonly id: string;
  readonly paidSince: Date;
  readonly since?: Date;
}

quota(10_000, Every.MONTH);
quota({ free: 100, paid: 1000 }, Every.DAY, { timeZone: "Asia/Kathmandu" });
quota(({ perDay }: Team) => perDay, Every.DAY, { fallback: 60, counts: "cents" });
quota(100, Every.WEEK, {
  overLimit: OverLimit.LOG_ONLY,
  whenStoreDown: { countInProcess: 30 },
});
parseRate("5/minute", { block: { for: { minutes: 10 } } });

quota(10_000, Every.MONTH, { begins: (who: Customer) => who.paidSince });
quota({ free: 100, paid: 1000 }, Every.YEAR, { begins: (who: Customer) => who.paidSince });
quota(({ perDay }: Team) => perDay, Every.WEEK, { begins: ({ id }) => id, fallback: 60 });
quota(100, Every.YEAR, { begins: () => "2026-04-01" });
quota(100, Every.MONTH as Every, { begins: (who: Customer) => who.paidSince });

// @ts-expect-error Expected at least 2 arguments, but got 1
quota(100);
// @ts-expect-error is not assignable to parameter of type 'Every'
quota(100, { days: 1 });
// @ts-expect-error '"month"' is not assignable to parameter of type 'Every'
quota(100, "month");
// @ts-expect-error Property 'HOUR' does not exist
quota(100, Every.HOUR);
// @ts-expect-error 'burst' does not exist
quota(100, Every.DAY, { burst: 5 });
// @ts-expect-error Did you mean to write 'timeZone'?
quota(100, Every.DAY, { timezone: "Europe/Berlin" });
// @ts-expect-error is not assignable to type 'OverLimit
quota(100, Every.DAY, { overLimit: { waitUpTo: { seconds: 5 } } });
// @ts-expect-error 'block' does not exist
quota(100, Every.DAY, { block: { for: { hours: 1 } } });
// @ts-expect-error Expected 3 arguments, but got 2
quota(({ perDay }: Team) => perDay, Every.DAY);

// @ts-expect-error A quota for a day begins at midnight for everybody
quota(100, Every.DAY, { begins: (who: Customer) => who.paidSince });
// @ts-expect-error Type 'undefined' is not assignable to type 'string | Date'
quota(100, Every.MONTH, { begins: (who: Customer) => who.since });
// @ts-expect-error Type 'number' is not assignable to type 'string | Date'
quota(100, Every.MONTH, { begins: (who: Customer) => who.paidSince.getTime() });
// @ts-expect-error The function has to take a caller: a name, or an object with an `id`
quota(100, Every.MONTH, { begins: (team: { teamId: string }) => team.teamId });
// @ts-expect-error 'string' is not assignable to type
quota(100, Every.MONTH, { begins: "2026-01-31" });
// @ts-expect-error 'begins' does not exist
rate(100, { days: 30 }, { begins: (who: Customer) => who.paidSince });
