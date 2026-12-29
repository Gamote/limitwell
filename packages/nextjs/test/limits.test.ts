import { concurrency, everyone, failures, rate, skip } from "limitwell";
import { notFound, redirect } from "next/navigation.js";
import { NextRequest, NextResponse } from "next/server.js";
import { expect, it } from "vitest";
import { HeaderStyle, nextLimiter } from "../src/index.ts";
import {
  askTimes,
  byAddress,
  makeRequest,
  minute,
  ok,
  settle,
  visitor,
  watchLimits,
} from "./test-app.ts";

it("lets each visitor in as often as the limit says, and tells the others when to come back", async () => {
  const { limits, notices } = watchLimits({ perVisitor: rate(2, minute) });
  const GET = nextLimiter(limits)({ perVisitor: byAddress }, ok);
  expect(await askTimes(2, GET)).toEqual([200, 200]);
  const refused = await GET(makeRequest(), {});
  expect([refused.status, refused.headers.get("content-type")]).toEqual([
    429,
    "application/json; charset=utf-8",
  ]);
  expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(60);
  expect(await refused.json()).toEqual({
    statusCode: 429,
    error: "Too Many Requests",
    message: "Too many requests. Try again in 60 seconds",
    limit: "perVisitor",
    reason: "OVER_LIMIT",
  });
  expect(await askTimes(1, GET, { headers: { "x-forwarded-for": "203.0.113.8" } })).toEqual([200]);
  expect(notices).toEqual([]);
});

it("gives the handler what Next.js gives, and what the request holds", async () => {
  const { limits } = watchLimits({ perVisitor: rate(9, minute) });
  const limiter = nextLimiter(limits);
  const GET = limiter(
    { perVisitor: byAddress },
    async (request, { params }: { params: Promise<{ id: string }> }) => {
      const { id } = await params;
      const left = limiter.held(request)?.limits.perVisitor?.left;
      return Response.json({ id, path: request.nextUrl.pathname, left });
    },
  );
  const answer = await GET(makeRequest("/things/7"), { params: Promise.resolve({ id: "7" }) });
  expect(await answer.json()).toEqual({ id: "7", path: "/things/7", left: 8 });
});

it("runs in a test of an app, whose request may have no headers", async () => {
  const { limits } = watchLimits({ perUser: rate(1, minute) });
  const GET = nextLimiter(limits)({ perUser: () => "ada" }, ok);
  const ask = async () => (await GET(new NextRequest("http://localhost/"), {})).status;
  expect([await ask(), await ask()]).toEqual([200, 429]);
});

it("waits for a function that finds the user, and runs nothing below a refusal", async () => {
  const { limits, notices } = watchLimits({ perUser: rate(1, minute), together: rate(9, minute) });
  let ran = 0;
  const byUser = async ({ cookies }: NextRequest) => {
    await settle();
    return cookies.get("user")?.value ?? skip;
  };
  const GET = nextLimiter(limits)({ perUser: byUser, together: () => everyone }, () => {
    ran += 1;
    return ok();
  });
  expect(await askTimes(2, GET, { headers: { cookie: "user=ada" } })).toEqual([200, 429]);
  expect(await askTimes(2, GET)).toEqual([200, 200]);
  expect(ran).toBe(3);
  expect(notices).toEqual([]);
});

it("hands on what a function for the caller answers in place of the route, and counts the others", async () => {
  const { limits, notices } = watchLimits({
    perUser: rate(9, minute),
    perVisitor: rate(2, minute),
  });
  const toSignIn = { digest: expect.stringContaining("/login") };
  let ran = 0;
  const who = { perUser: async () => redirect("/login"), perVisitor: byAddress };
  const GET = nextLimiter(limits)(who, () => {
    ran += 1;
    return ok();
  });
  await expect(GET(makeRequest(), {})).rejects.toMatchObject(toSignIn);
  await expect(GET(makeRequest(), {})).rejects.toMatchObject(toSignIn);
  expect(await askTimes(1, GET)).toEqual([429]);
  expect([ran, notices]).toEqual([0, []]);
});

it("names the route in a notice without what stands in its address", async () => {
  const { limits, notices } = watchLimits({ perUser: rate(9, minute) });
  const GET = nextLimiter(limits)({ perUser: () => undefined as unknown as string }, ok);
  const params = Promise.resolve({ token: "se cret", rest: ["a", "b"] });
  await GET(makeRequest("/verify/se%20cret/a/b?key=hidden"), { params });
  expect(notices).toMatchObject([{ route: "GET /verify/[token]/[rest]/[rest]" }]);
});

it("counts by address when a function for the caller fails, and says so", async () => {
  const { limits, notices } = watchLimits({ perUser: rate(1, minute) });
  const GET = nextLimiter(limits)({ perUser: () => Promise.reject(new Error("no session")) }, ok);
  expect(await askTimes(2, GET)).toEqual([200, 429]);
  expect((await limits.inspect({ perUser: visitor })).perUser?.left).toBe(0);
  expect(notices).toMatchObject([{ code: "CALLER_MISSING", route: "GET /" }]);
});

it("answers with a status that fits a request which can never get in", async () => {
  const { limits } = watchLimits({
    tokens: rate(100, minute, { counts: "tokens" }),
    closed: rate(0, minute),
  });
  const limiter = nextLimiter(limits);
  const cost = ({ nextUrl }: NextRequest) => ({ tokens: Number(nextUrl.searchParams.get("n")) });
  const ask = limiter({ tokens: byAddress }, ok, { cost });
  const large = await ask(makeRequest("/?n=101"), {});
  expect([large.status, large.headers.get("retry-after")]).toEqual([413, null]);
  expect((await ask(makeRequest("/?n=60"), {})).status).toBe(200);
  expect((await limits.inspect({ tokens: visitor })).tokens?.left).toBe(40);
  expect(await askTimes(1, limiter({ closed: byAddress }, ok))).toEqual([403]);
});

it("charges the real cost that the handler knows only after reading the body", async () => {
  const { limits } = watchLimits({ tokens: rate(100, minute, { counts: "tokens" }) });
  const limiter = nextLimiter(limits);
  const POST = limiter(
    { tokens: byAddress },
    async (request) => {
      const { length } = (await request.json()) as { length: number };
      limiter.held(request)?.setCost({ tokens: length });
      return ok();
    },
    { cost: { tokens: 1 } },
  );
  await POST(makeRequest("/", { method: "POST", body: '{"length":30}' }), {});
  expect((await limits.inspect({ tokens: visitor })).tokens?.left).toBe(70);
});

it.each([
  { what: "an answer of the app", answer: () => new Response("ok", { headers: { "x-own": "1" } }) },
  {
    what: "an answer that can't be changed",
    answer: () => {
      const answer = Response.redirect("http://localhost/there");
      expect(() => answer.headers.set("x-own", "1")).toThrow(TypeError);
      return answer;
    },
  },
])("tells with $what how much is left, and changes nothing else in it", async ({ answer }) => {
  const { limits } = watchLimits({ perVisitor: rate(5, minute) });
  const GET = nextLimiter(limits, { headers: true })({ perVisitor: byAddress }, answer);
  const given = await GET(makeRequest(), {});
  const {
    "x-ratelimit-limit": size,
    "x-ratelimit-remaining": left,
    "x-ratelimit-reset": reset,
    ...rest
  } = Object.fromEntries(given.headers);
  expect([size, left, reset]).toEqual(["5", "4", "60"]);
  const own = answer();
  expect([given.status, rest, await given.text()]).toEqual([
    own.status,
    Object.fromEntries(own.headers),
    await own.text(),
  ]);
});

it("tells nothing of what is left with a redirect, which a client might not follow then", async () => {
  const { limits } = watchLimits({ perVisitor: rate(5, minute) });
  const limiter = nextLimiter(limits, { headers: HeaderStyle.DRAFT_12 });
  const readLeft = async (answer: () => Response) =>
    (await limiter({ perVisitor: byAddress }, answer)(makeRequest(), {})).headers.get("ratelimit");
  expect(await readLeft(ok)).toContain("perVisitor");
  expect(await readLeft(() => NextResponse.redirect("http://localhost/there"))).toBeNull();
});

it("hands on what a handler throws to answer, with everything that belongs to it", async () => {
  const { limits } = watchLimits({ perVisitor: rate(5, minute), open: concurrency(1) });
  const limiter = nextLimiter(limits, { headers: true });
  const thrown: unknown[] = [];
  for (const answer of [() => redirect("/there"), () => notFound()]) {
    const GET = limiter({ perVisitor: byAddress, open: byAddress }, answer);
    await GET(makeRequest(), {}).catch((error) => thrown.push(error));
  }
  expect(thrown).toMatchObject([
    { digest: expect.stringMatching(/^NEXT_REDIRECT;.*\/there;307;$/) },
    { digest: "NEXT_HTTP_ERROR_FALLBACK;404" },
  ]);
});

it("answers as the app says, or in the standard format", async () => {
  const { limits } = watchLimits({ perVisitor: rate(0, minute), other: rate(0, minute) });
  const limiter = nextLimiter(limits, {
    problemDetails: true,
    refuse: async ({ limit }, { nextUrl }) =>
      limit === "perVisitor" ? new Response(`no ${nextUrl.pathname}`, { status: 420 }) : undefined,
  });
  const own = await limiter({ perVisitor: byAddress }, ok)(makeRequest("/things"), {});
  expect([own.status, await own.text()]).toEqual([420, "no /things"]);
  const standard = await limiter({ other: byAddress }, ok)(makeRequest(), {});
  expect(standard.headers.get("content-type")).toBe("application/problem+json");
  expect(await standard.json()).toMatchObject({ status: 403, limit: "other" });
});

it.each([
  { problemDetails: false, says: "Too many requests. Try again in 60 seconds" },
  { problemDetails: true, says: "Too many requests. Try again in 60 seconds" },
])(
  "refuses a server action in the one form whose sentence Next.js shows, with problemDetails: $problemDetails",
  async ({ problemDetails, says }) => {
    const { limits } = watchLimits({ perVisitor: rate(1, minute) });
    const proxy = nextLimiter(limits, { problemDetails })({ perVisitor: byAddress });
    const action = { method: "POST", headers: { "next-action": "7f" } };
    expect(await proxy(makeRequest("/login", action))).toBeUndefined();
    const refused = await proxy(makeRequest("/login", action));
    expect([refused?.status, refused?.headers.get("content-type")]).toEqual([429, "text/plain"]);
    expect(await refused?.text()).toBe(says);
  },
);

it("answers in `proxy.ts` only when it refuses, unless the app gives it an answer", async () => {
  const { limits, notices } = watchLimits({ perVisitor: rate(2, minute) });
  const limiter = nextLimiter(limits, { headers: true });
  const proxy = limiter({ perVisitor: byAddress });
  expect(await proxy(makeRequest())).toBeUndefined();
  const own = limiter({ perVisitor: byAddress }, () => NextResponse.next());
  const { headers } = await own(makeRequest(), {});
  expect([headers.get("x-middleware-next"), headers.get("x-ratelimit-remaining")]).toEqual([
    "1",
    "0",
  ]);
  const refused = await proxy(makeRequest());
  expect([refused?.status, refused?.headers.get("x-ratelimit-remaining")]).toEqual([429, "0"]);
  expect(notices).toEqual([]);
});

it("changes nothing in an answer that the app keeps and sends again", async () => {
  const { limits } = watchLimits({ perVisitor: rate(5, minute) });
  const done = new Response(null, { status: 204, statusText: "Done" });
  const POST = nextLimiter(limits, { headers: true })({ perVisitor: byAddress }, () => done);
  const { status, statusText, headers } = await POST(makeRequest(), {});
  expect([status, statusText, headers.get("x-ratelimit-remaining")]).toEqual([204, "Done", "4"]);
  expect([...done.headers]).toEqual([]);
});

it("leaves to Next.js what is no answer, so that its error names it", async () => {
  const { limits } = watchLimits({ perVisitor: rate(5, minute) });
  const data = { id: 7 };
  const GET = nextLimiter(limits, { headers: true })({ perVisitor: byAddress }, () => data);
  expect(await GET(makeRequest(), {})).toBe(data);
});

it("counts once where one limiter stands in another", async () => {
  const { limits } = watchLimits({ perVisitor: rate(9, minute), open: concurrency(1) });
  const limiter = nextLimiter(limits, { headers: true });
  let held: unknown;
  const inner = limiter({ open: byAddress }, (request) => {
    held = limiter.held(request)?.limits;
    return ok();
  });
  const both = limiter({ perVisitor: byAddress, open: byAddress }, inner);
  const answer = await limiter({ perVisitor: byAddress }, both)(makeRequest(), {});
  expect([answer.status, answer.headers.get("x-ratelimit-remaining")]).toEqual([200, "8"]);
  expect(held).toMatchObject({ perVisitor: { left: 8 }, open: { left: 0 } });
  expect((await limits.inspect({ perVisitor: visitor })).perVisitor?.left).toBe(8);
});

it("refuses a mistake when the app starts, in words of Next.js", async () => {
  const { limits, notices } = watchLimits({ perVisitor: rate(9, minute), open: concurrency(1) });
  const attempts = watchLimits({ signIns: failures(3, minute) }).limits;
  const make = nextLimiter as unknown as (...given: readonly unknown[]) => typeof limiter;
  const limiter = make(limits) as unknown as (...given: readonly unknown[]) => unknown;
  expect(() => make({ perVisitor: rate(9, minute) })).toThrow("nextLimiter() takes what");
  expect(() => make(attempts)).toThrow("{ failed: (response) => response.status === 401 }");
  expect(() => limiter({ perVisitr: byAddress }, ok)).toThrow('no limit called "perVisitr"');
  expect(() => limiter({ perVisitor: "ada" }, ok)).toThrow("async () => (await auth()).user.id");
  expect(() => limiter({}, ok)).toThrow("Name at least one limit");
  expect(() => limiter(ok, { perVisitor: byAddress })).toThrow("After its limits");
  expect(() => limiter({ open: byAddress })).toThrow("`proxy.ts` never learns");
  const proxy = limiter({ open: byAddress }, () => undefined) as typeof ok;
  const event = { waitUntil: () => undefined };
  await expect(Reflect.apply(proxy, undefined, [makeRequest(), event])).rejects.toThrow(
    "`proxy.ts` never learns",
  );
  expect(notices).toEqual([]);
});
