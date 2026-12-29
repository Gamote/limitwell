import { nextLimiter } from "@limitwell/nextjs";
import { addressKey, concurrency, defineLimits, failures, rate } from "limitwell";

export const limits = defineLimits({
  perVisitor: rate(3, { minutes: 1 }),
  perUser: rate(2, { minutes: 1 }),
  together: rate(2, { minutes: 1 }),
  exports: concurrency(1),
  signIns: failures(2, { minutes: 15 }),
});

export const limiter = nextLimiter(limits, {
  failed: (response) => response.status === 401,
  headers: true,
});

export const byAddress = ({ headers }) =>
  addressKey(headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "");
