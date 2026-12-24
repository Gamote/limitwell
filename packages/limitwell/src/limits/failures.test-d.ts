import { Burst, OverLimit } from "./choices.js";
import { failures } from "./failures.js";

failures(5, { minutes: 15 });
failures(5, { minutes: 15 }, { burst: Burst.WHOLE_LIMIT, overLimit: OverLimit.REFUSE });
failures(5, { minutes: 15 }, { block: { for: { hours: 1 } } });

// @ts-expect-error 'counts' does not exist
failures(5, { minutes: 15 }, { counts: "tokens" });
