import { expect, it } from "vitest";
import type { Claim } from "../claims/claim.js";
import { LimitKind } from "../limits/limit.js";
import { checkSettings } from "../limits/settings.js";
import { WaitingCallers } from "./waiting-callers.js";

const overLimit = { waitUpTo: { seconds: 1 }, maxWaiting: { perCaller: 2 } };
const settings = checkSettings(LimitKind.CONCURRENCY, 1, undefined, { overLimit });
const model = { name: "model", limit: { key: "model" }, settings, isEveryone: true };

/** Asks for one user at a limit that all share. */
const claimOf = (caller: string) =>
  ({
    parts: [{ caller, settings: {}, isEveryone: false }, model],
    namedBefore: [],
  }) as unknown as Claim;

it("keeps nothing about those who no longer wait, nor about their callers", () => {
  const waiting = new WaitingCallers();
  for (let i = 0; i < 1000; i++) {
    const claims = [claimOf(`user ${i}`), claimOf(`user ${i}`)];
    for (const claim of claims) waiting.add(claim);
    expect(waiting.partFull(claimOf(`user ${i}`))).toBe(model);
    // Whoever is told to go may be told so twice.
    for (const claim of [...claims, ...claims]) waiting.remove(claim);
    expect(waiting.partFull(claimOf(`user ${i}`))).toBeUndefined();
  }
  expect(waiting.size).toBe(0);
});
