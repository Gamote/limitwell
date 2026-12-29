import { byAddress, limiter } from "../../../lib/limits.js";

export const GET = limiter({ perVisitor: byAddress }, async () => Response.json(["a thing"]));
