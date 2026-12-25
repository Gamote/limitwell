import { describe, expect, it } from "vitest";
import { LimitKind } from "../limits/limit.js";
import type { StoreLimit } from "../stores/store.js";
import { EntriesAtPace, ExactEntries } from "./entries.js";

const limit: StoreLimit = {
  kind: LimitKind.RATE,
  limiter: "app",
  name: "tokens",
  key: "tokens",
  units: 1,
  size: 100,
  microsecondsPerUnit: 1000,
  countsForMs: 0,
  groupMs: 0,
  tellFrees: false,
  enforced: true,
};

describe("the times at a pace", () => {
  it("follow the front, whatever it needs itself, when that may ask sooner than the state says", () => {
    const entries = new EntriesAtPace(limit, { now: 5000, fullAgainMs: 300 });
    entries.add(10);
    entries.add(20);
    expect(entries.timeFor(5, 5050)).toBe(5075);
  });

  it("follow the state when more is free than the front needs", () => {
    const entries = new EntriesAtPace(limit, { now: 5000, fullAgainMs: 80 });
    entries.add(30);
    expect(entries.timeFor(40, 5060)).toBe(5050);
  });
});

describe("the times where units count exactly", () => {
  const exact: StoreLimit = {
    ...limit,
    size: 10,
    microsecondsPerUnit: 100_000,
    countsForMs: 1000,
    tellFrees: true,
  };
  const releases = [
    { at: 100, units: 4 },
    { at: 200, units: 6 },
  ];
  const startAt = (evenlyFrom?: number) =>
    new ExactEntries(exact, { releases, left: 0, now: 50, evenlyFrom });

  it("come when enough is free, and never before the front may ask", () => {
    const entries = startAt();
    expect([4, 5].map((units) => entries.timeFor(units))).toEqual([100, 200]);
    expect(entries.timeFor(4, 150)).toBe(150);
  });

  it("leave for the next one what the one before didn't need, from its time on", () => {
    const entries = startAt();
    entries.add(5);
    expect(entries.timeFor(5)).toBe(200);
  });

  it("know when what has got in comes free again", () => {
    const entries = startAt();
    entries.add(4);
    entries.add(6);
    expect([4, 5].map((units) => entries.timeFor(units))).toEqual([1100, 1200]);
  });

  it("never go back when what was charged last counts longer than what gets in after it", () => {
    const entries = new ExactEntries(
      { ...exact, groupMs: 50 },
      { releases: [{ at: 1100, units: 8 }], left: 2, now: 50, evenlyFrom: undefined },
    );
    entries.add(2);
    expect([8, 9].map((units) => entries.timeFor(units))).toEqual([1100, 1100]);
  });

  it("come one after the other when units have to pass at the pace", () => {
    const entries = startAt(500);
    expect(entries.timeFor(2)).toBe(700);
    entries.add(2);
    expect(entries.timeFor(1)).toBe(800);
  });
});
