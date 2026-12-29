import type { Context } from "hono";
import { matchedRoutes } from "hono/route";

type Route = ReturnType<typeof matchedRoutes>[number];

/** The line of the app where the middleware stands that runs now. */
export function findThisRoute(c: Context): Route | undefined {
  return listRoutes(c)?.[c.req.routeIndex];
}

/** `use` puts it in front of every method, and with a `*` in front of every route below that. */
export function isInFrontOfMany(c: Context): boolean {
  const { method, path = "" } = findThisRoute(c) ?? {};
  return method === "ALL" && path.includes("*");
}

/**
 * Hono 4 tells it with the request too. Its helper finds nothing for an app that loads Hono with `require`, since the app
 * then has another copy of it than this package. Hono 5 has only the helper, and one copy.
 */
function listRoutes(c: Context): readonly Route[] | undefined {
  const req: Context["req"] & { readonly matchedRoutes?: readonly Route[] } = c.req;
  if (req.matchedRoutes !== undefined) return req.matchedRoutes;
  try {
    return matchedRoutes(c);
  } catch {
    return undefined;
  }
}
