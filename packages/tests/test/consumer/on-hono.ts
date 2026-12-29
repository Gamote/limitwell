// The types of Hono 5 need TypeScript 5.7, so this isn't in `app.ts`, which older ones read too.
import assert from "node:assert/strict";
import { type HonoLimiterOptions, honoLimiter } from "@limitwell/hono";
import { Hono } from "hono";
import { defineLimits, failures } from "limitwell";

const attempts = { perEmail: failures(1, { minutes: 15 }) };
export const options: HonoLimiterOptions<typeof attempts> = {
  failed: (c) => c.res.status === 401,
};
export const limiter = honoLimiter(defineLimits(attempts), options);
export const countEmails = limiter({ perEmail: (c) => `${c.req.query("email")}` });
const app = new Hono().get("/sign-in", countEmails, (c) => {
  assert.equal(limiter.held(c)?.limits.perEmail?.left, 0);
  return c.text("no", 401);
});
const statuses: number[] = [];
for (const email of ["ada", "ada", "bob"])
  statuses.push((await app.request(`/sign-in?email=${email}`)).status);
assert.deepEqual(statuses, [401, 429, 401]);
