import { byAddress, limiter } from "../../../../lib/limits.js";

export const dynamic = "force-static";

export const GET = limiter({ perVisitor: byAddress }, async () => Response.json("for everybody"));
