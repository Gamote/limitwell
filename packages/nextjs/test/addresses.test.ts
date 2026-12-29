import { addressKey, rate } from "limitwell";
import type { NextRequest } from "next/server.js";
import { expect, it } from "vitest";
import { nextLimiter } from "../src/index.ts";
import { askTimes, byAddress, minute, ok, visitor, watchLimits } from "./test-app.ts";

const HOPWALK = "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/nextjs.md";

/** What a log says after two requests with these headers. */
async function askWith(
  headers: Readonly<Record<string, string>>,
  who: (request: NextRequest) => string = byAddress,
) {
  const { limits, notices } = watchLimits({ perVisitor: rate(9, minute) });
  const GET = nextLimiter(limits)({ perVisitor: who }, ok);
  expect(await askTimes(2, GET, { headers })).toEqual([200, 200]);
  return notices;
}

it("takes the address that the proxy added, and the log stays empty", async () => {
  expect(await askWith({ "x-forwarded-for": "198.51.100.1, 203.0.113.7" })).toEqual([]);
});

it("says so when visitors come through Cloudflare, and its own address is counted", async () => {
  const headers = { "cf-connecting-ip": "198.51.100.1" };
  expect(await askWith(headers)).toMatchObject([
    { code: "PROXY_NOT_TRUSTED", message: expect.stringContaining(HOPWALK) },
  ]);
  expect(await askWith(headers, () => "ada")).toEqual([]);
  const fromCloudflare = (request: NextRequest) =>
    addressKey(request.headers.get("cf-connecting-ip") ?? "");
  expect(await askWith(headers, fromCloudflare)).toEqual([]);
});

it("says so when there is no address in what the app reads", async () => {
  expect(await askWith({ "x-forwarded-for": "unknown" })).toMatchObject([
    {
      code: "CALLER_MISSING",
      message: expect.stringContaining("the last address in X-Forwarded-For"),
    },
  ]);
});

it("counts who names nobody by the address that the proxy added", async () => {
  const { limits, codes } = watchLimits({ perUser: rate(1, minute) });
  const nobody = () => undefined as unknown as string;
  const headers = { "x-forwarded-for": "198.51.100.1, 203.0.113.7" };
  const GET = nextLimiter(limits)({ perUser: nobody }, ok);
  expect(await askTimes(2, GET, { headers })).toEqual([200, 429]);
  expect((await limits.inspect({ perUser: visitor })).perUser?.left).toBe(0);
  expect(codes()).toEqual(["CALLER_MISSING"]);
});
