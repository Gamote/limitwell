import { everyone } from "limitwell";
import { limiter } from "../../../lib/limits.js";

/** It reads nothing of its request, so Next.js would answer it once, when the app is built. */
export const GET = limiter({ together: () => everyone }, () => Response.json("the same for all"));
