import { concurrency, failures } from "limitwell";
import { notFound, redirect } from "next/navigation.js";
import { expect, it } from "vitest";
import { nextLimiter } from "../src/index.ts";
import {
  askTimes,
  byAddress,
  makeRequest,
  minute,
  settle,
  visitor,
  watchLimits,
} from "./test-app.ts";

function limitSignIns(failed = (response: Response) => response.status === 401) {
  const watched = watchLimits({ signIns: failures(2, minute), open: concurrency(1) });
  const left = async () => (await watched.limits.inspect({ signIns: visitor })).signIns?.left;
  return { ...watched, left, limiter: nextLimiter(watched.limits, { failed }) };
}

it("counts wrong passwords, and no right ones", async () => {
  const { limiter, notices } = limitSignIns();
  const POST = limiter({ signIns: byAddress }, async (request) =>
    (await request.text()) === "right"
      ? new Response("hello")
      : new Response("no", { status: 401 }),
  );
  const statuses: number[] = [];
  for (const body of ["right", "wrong", "right", "wrong", "right"])
    statuses.push((await POST(makeRequest("/", { method: "POST", body }), {})).status);
  expect(statuses).toEqual([200, 401, 200, 401, 429]);
  expect(notices).toEqual([]);
});

it.each<{
  how: string;
  failed: (response: Response) => boolean;
  answer: () => never;
  left: number;
}>([
  {
    how: "a thrown refusal",
    failed: ({ status }) => status === 404,
    answer: () => notFound(),
    left: 1,
  },
  {
    how: "a redirect back to the form, by its address",
    failed: ({ headers }) => headers.get("location") === "/login?error=1;2",
    answer: () => redirect("/login?error=1;2"),
    left: 1,
  },
  {
    how: "a redirect to another page",
    failed: ({ headers }) => headers.get("location") === "/login",
    answer: () => redirect("/shop"),
    left: 2,
  },
  {
    how: "an error, which Next.js answers with 500",
    failed: ({ status }) => status === 500,
    answer: () => {
      throw new Error("no database");
    },
    left: 1,
  },
])("asks `failed` about $how", async ({ failed, answer, left }) => {
  const { limiter, left: readLeft } = limitSignIns(failed);
  const POST = limiter({ signIns: byAddress }, answer);
  await expect(POST(makeRequest(), {})).rejects.toThrow();
  expect(await readLeft()).toBe(left);
});

it("shows `failed` the error that Next.js sends when a handler gives no answer", async () => {
  const { limiter, left } = limitSignIns(({ status }) => status === 500);
  await limiter({ signIns: byAddress }, () => undefined)(makeRequest(), {});
  expect(await left()).toBe(1);
});

it("doesn't ask `failed` about what another limit has refused", async () => {
  const { limiter, left } = limitSignIns(() => true);
  const held = Promise.withResolvers<Response>();
  const POST = limiter({ signIns: byAddress, open: byAddress }, () => held.promise);
  const first = POST(makeRequest(), {});
  await settle();
  expect(await askTimes(1, POST)).toEqual([429]);
  held.resolve(new Response("hello"));
  await first;
  expect(await left()).toBe(1);
});

it("counts whoever leaves before the password is checked, or leaving would be a way to guess", async () => {
  const { limiter, left } = limitSignIns();
  const leaving = new AbortController();
  const POST = limiter({ signIns: byAddress }, async (request) => {
    leaving.abort();
    limiter.held(request)?.signal.throwIfAborted();
    return new Response("hello");
  });
  const answer = await POST(makeRequest("/", { signal: leaving.signal }), {});
  expect(answer.status).toBe(499);
  expect(await left()).toBe(1);
});
