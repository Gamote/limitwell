import { Burst, OverLimit, StoreDown } from "./choices.js";
import { rate } from "./rate.js";

interface Team {
  readonly id: string;
  readonly perMinute: number;
}

// What a rate takes.
rate(100, { minutes: 1 });
rate({ free: 1, paid: 2 }, { hours: 1, minutes: 30 }, { burst: { free: 1, paid: 1 } });
rate({ free: 1, paid: 2 }, { minutes: 1 }, { burst: Burst.WHOLE_LIMIT, counts: "tokens" });
rate(({ perMinute }: Team) => perMinute, { minutes: 1 }, { fallback: 60 });
rate(
  (team: Team) => team.perMinute,
  { minutes: 1 },
  { burst: (team) => team.perMinute / 2, fallback: 60 },
);
rate(
  100,
  { minutes: 1 },
  { overLimit: { waitUpTo: { seconds: 5 } }, whenStoreDown: StoreDown.REFUSE },
);

rate(5, { minutes: 1 }, { block: { for: { minutes: 10 }, upTo: { days: 1 } } });

// @ts-expect-error Did you mean to write 'minutes'?
rate(5, { minuets: 15 });
// @ts-expect-error 'number' is not assignable to parameter of type 'Duration'
rate(5, 60);
// @ts-expect-error '{}' is not assignable to parameter of type 'Duration'
rate(5, {});
// @ts-expect-error 'number' is not assignable to parameter of type 'Duration'
rate({ minutes: 1 }, 100);
// @ts-expect-error Expected at least 2 arguments, but got 1
rate(100);
// @ts-expect-error Expected at least 2 arguments, but got 1
rate("100/minute");

// A function may fail, so it needs a number to fall back to, and only a function does.
// @ts-expect-error Expected 3 arguments, but got 2
rate(({ perMinute }: Team) => perMinute, { minutes: 1 });
// @ts-expect-error Property 'fallback' is missing
rate(({ perMinute }: Team) => perMinute, { minutes: 1 }, { burst: 5 });
// @ts-expect-error 'fallback' does not exist
rate(100, { minutes: 1 }, { fallback: 60 });
// @ts-expect-error The function has to take a caller: a name, or an object with an `id`
rate((team: { teamId: string }) => team.teamId.length, { minutes: 1 }, { fallback: 60 });

// @ts-expect-error Property 'paid' is missing
rate({ free: 1, paid: 2 }, { minutes: 1 }, { burst: { free: 1 } });
// @ts-expect-error '"all"' is not assignable
rate(100, { minutes: 1 }, { burst: "all" });
// @ts-expect-error '"WAIT"' is not assignable to type
rate(100, { minutes: 1 }, { overLimit: "WAIT" });
// @ts-expect-error '"LOG_ONLY"' is not assignable to type
rate(100, { minutes: 1 }, { whenStoreDown: OverLimit.LOG_ONLY });

// @ts-expect-error 'minutes' does not exist in type 'Block'
rate(5, { minutes: 1 }, { block: { minutes: 10 } });
// @ts-expect-error Property 'for' is missing
rate(5, { minutes: 1 }, { block: { upTo: { hours: 1 } } });
// @ts-expect-error 'number' is not assignable to type 'Duration'
rate(5, { minutes: 1 }, { block: { for: 600 } });
// @ts-expect-error 'boolean' is not assignable to type 'Block'
rate(5, { minutes: 1 }, { block: true });
// @ts-expect-error A limit that counts a unit can't block
rate(500, { hours: 1 }, { counts: "cents", block: { for: { hours: 1 } } });
