import { LimitError } from "limitwell";
import { connection, type NextRequest } from "next/server.js";

const NEVER_ASKED =
  'This route is limited, but `dynamic = "force-static"` lets Next.js answer it once for everybody, so the limit would never count. Take that line out';

/**
 * Next.js answers a route once for everybody, already when the app is built, if its handler reads nothing of the request.
 * This reads its headers. Each real request has some, and `force-static` hides them.
 */
export function needRealRequest({ headers }: NextRequest): void {
  if (headers.keys().next().done && isWithinNext()) throw new LimitError(NEVER_ASKED);
}

/** A test of an app may call a route by itself, with a request that has no headers. */
function isWithinNext(): boolean {
  try {
    void connection();
    return true;
  } catch {
    return false;
  }
}
