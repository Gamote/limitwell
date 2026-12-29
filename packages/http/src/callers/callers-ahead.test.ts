import { skip } from "limitwell";
import { expect, it } from "vitest";
import { CallersAhead } from "./callers-ahead.js";

const toSignIn = new Error("to the sign-in");
const request = {};

/** What the limits hear about the request, after it was asked about. */
async function nameAhead(callers: Readonly<Record<string, () => unknown>>) {
  const ahead = new CallersAhead(callers, (error) => error === toSignIn);
  await ahead.ask(request);
  return { ...ahead, answer: ahead.readAnswer(request) };
}

it("tells the limits at once whom an app has found with `await`", async () => {
  const { callers } = await nameAhead({
    perUser: async () => "ada",
    perVisitor: () => "192.0.2.1",
  });
  expect([callers["perUser"]?.(request), callers["perVisitor"]?.(request)]).toEqual([
    "ada",
    "192.0.2.1",
  ]);
  expect(callers["perUser"]?.({})).toBeUndefined();
});

it("keeps an error for the limit whose caller it is", async () => {
  const { callers, answer } = await nameAhead({
    perUser: () => Promise.reject(new Error("no session")),
    perVisitor: () => "192.0.2.1",
  });
  expect(() => callers["perUser"]?.(request)).toThrow("no session");
  expect([callers["perVisitor"]?.(request), answer]).toEqual(["192.0.2.1", undefined]);
});

it("keeps what a function throws to answer the request, and skips only its limit", async () => {
  const { callers, answer } = await nameAhead({
    perVisitor: () => "192.0.2.1",
    perUser: () => {
      throw toSignIn;
    },
  });
  expect([callers["perVisitor"]?.(request), callers["perUser"]?.(request)]).toEqual([
    "192.0.2.1",
    skip,
  ]);
  expect(answer).toBe(toSignIn);
});
