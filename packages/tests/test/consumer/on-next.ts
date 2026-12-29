// The types of Next.js need a newer TypeScript than the oldest, so this isn't in `app.ts`, which older ones read too.
import assert from "node:assert/strict";
import { type NextLimiterOptions, nextLimiter } from "@limitwell/nextjs";
import { defineLimits, failures } from "limitwell";
import { NextRequest } from "next/server.js";

const attempts = { perEmail: failures(1, { minutes: 15 }) };
export const options: NextLimiterOptions<typeof attempts> = {
  failed: (response) => response.status === 401,
};
export const limiter = nextLimiter(defineLimits(attempts), options);
const POST = limiter(
  { perEmail: async ({ nextUrl }) => `${nextUrl.searchParams.get("email")}` },
  (request) => {
    assert.equal(limiter.held(request)?.limits.perEmail?.left, 0);
    return new Response("no", { status: 401 });
  },
);
const statuses: number[] = [];
for (const email of ["ada", "ada", "bob"]) {
  const request = new NextRequest(`http://localhost/sign-in?email=${email}`, { method: "POST" });
  statuses.push((await POST(request, undefined)).status);
}
assert.deepEqual(statuses, [401, 429, 401]);
