import { byAddress, limiter } from "./lib/limits.js";

export const proxy = limiter({ perVisitor: byAddress });

export const config = { matcher: ["/things/:path*", "/login"] };
