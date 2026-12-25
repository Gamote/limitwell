import { describe, expect, it, vi } from "vitest";
import { moveTimeByHand, pass } from "../../test/moved-time.ts";
import { Deadlines } from "./deadlines.ts";

const MS = 500;

describe("the deadlines of questions to a store", () => {
  moveTimeByHand();

  function openDeadlines() {
    const deadlines = new Deadlines(MS);
    const late: string[] = [];
    const start = (name: string) => deadlines.start(() => late.push(name));
    return { deadlines, late, start };
  }

  it("gives each its whole time, whichever began before it and has its answer", async () => {
    const { deadlines, late, start } = openDeadlines();
    const first = start("first");
    await pass(200);
    start("second");
    const third = start("third");
    await pass(100);
    start("fourth");
    for (const answered of [third, first]) expect(deadlines.end(answered)).toBe(true);
    await pass(399);
    expect(late).toEqual([]);
    await pass(2);
    expect(late).toEqual(["second"]);
    await pass(100);
    expect(late).toEqual(["second", "fourth"]);
  });

  it("gives more time to those that waited while the process stood still, and to nobody else", async () => {
    const { late, start } = openDeadlines();
    start("before");
    const { now } = performance;
    performance.now = () => now.call(performance) + 100;
    await pass(MS);
    start("after");
    await pass(99);
    expect(late).toEqual([]);
    await pass(2);
    expect(late).toEqual(["before"]);
    await pass(MS - 101);
    expect(late).toEqual(["before"]);
    await pass(2);
    expect(late).toEqual(["before", "after"]);
    performance.now = now;
  });

  it("still takes an answer that is here in the moment in which the time is over", async () => {
    const { deadlines, late, start } = openDeadlines();
    const asked = start("asked");
    const isInTime = new Promise((resolve) => {
      setTimeout(() => resolve(deadlines.end(asked)), MS);
    });
    await pass(MS + 1);
    expect(await isInTime).toBe(true);
    expect(late).toEqual([]);
  });

  it("knows an answer that comes too late", async () => {
    const { deadlines, start } = openDeadlines();
    const asked = start("asked");
    await pass(MS + 1);
    expect(deadlines.end(asked)).toBe(false);
  });

  it("tells a store that looks at the signal only when nobody waits any more", async () => {
    const { start } = openDeadlines();
    const asked = start("asked");
    await pass(MS + 1);
    expect(asked.signal.aborted).toBe(true);
  });

  it("leaves no timer when nobody waits any more, or no program would end", async () => {
    const { deadlines, start } = openDeadlines();
    const [answered] = [start("answered"), start("late")];
    deadlines.end(answered);
    await pass(MS + 1);
    expect(vi.getTimerCount()).toBe(0);
    deadlines.end(start("answered too"));
    expect(vi.getTimerCount()).toBe(0);
  });
});
