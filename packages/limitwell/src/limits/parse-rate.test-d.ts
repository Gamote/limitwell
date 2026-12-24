import { Burst } from "./choices.js";
import { parseRate } from "./parse-rate.js";

declare const fromTheEnvironment: string | undefined;

parseRate("100/minute", { burst: Burst.WHOLE_LIMIT });
parseRate(fromTheEnvironment ?? "100/minute");

// @ts-expect-error 'string | undefined' is not assignable to parameter of type 'string'
parseRate(fromTheEnvironment);
