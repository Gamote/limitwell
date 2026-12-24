import { OverLimit } from "./choices.js";
import { concurrency } from "./concurrency.js";

interface Team {
  readonly id: string;
  readonly open: number;
}

concurrency(10, { overLimit: OverLimit.LOG_ONLY });
concurrency(10, { overLimit: { waitUpTo: { seconds: 5 }, maxWaiting: { perCaller: 20 } } });
concurrency(10, {
  overLimit: { waitUpTo: { seconds: 5 }, maxWaiting: { perCaller: 20, total: 40 } },
});
concurrency(10, { overLimit: { waitUpTo: { seconds: 5 }, takeTurns: true } });
concurrency(({ open }: Team) => open, { fallback: 5, counts: "credits" });

// @ts-expect-error Property 'waitUpTo' is missing
concurrency(10, { overLimit: { maxWaiting: { perCaller: 20 } } });
// @ts-expect-error 'perCaller' does not exist
concurrency(10, { overLimit: { waitUpTo: { seconds: 5 }, perCaller: 20 } });
// @ts-expect-error 'number' has no properties in common with type 'MaxWaiting'
concurrency(10, { overLimit: { waitUpTo: { seconds: 5 }, maxWaiting: 40 } });
// @ts-expect-error 'logOnly' does not exist
concurrency(10, { overLimit: { waitUpTo: { seconds: 5 }, logOnly: true } });
// @ts-expect-error 'burst' does not exist
concurrency(10, { burst: 5 });
// @ts-expect-error 'block' does not exist
concurrency(5, { block: { for: { minutes: 10 } } });
