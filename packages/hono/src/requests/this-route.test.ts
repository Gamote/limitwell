import type { Context } from "hono";
import { expect, it } from "vitest";
import { findThisRoute, isInFrontOfMany } from "./this-route.js";

/** As Hono 4 tells it. */
const at = (method: string, path: string) =>
  ({ req: { routeIndex: 0, matchedRoutes: [{ method, path }] } }) as unknown as Context;

it.each([
  { method: "ALL", path: "/*", isMany: true },
  { method: "ALL", path: "/api/*", isMany: true },
  { method: "ALL", path: "/login", isMany: false },
  { method: "GET", path: "/files/*", isMany: false },
])("$method $path stands in front of many routes: $isMany", ({ method, path, isMany }) => {
  expect(isInFrontOfMany(at(method, path))).toBe(isMany);
});

it("knows no route where Hono tells none, and goes on", () => {
  const c = { req: { routeIndex: 0 } } as Context;
  expect(findThisRoute(c)).toBeUndefined();
  expect(isInFrontOfMany(c)).toBe(false);
});
