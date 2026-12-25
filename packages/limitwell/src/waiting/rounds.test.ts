import { describe, expect, it } from "vitest";
import { type InRound, Leaving, Rounds } from "./rounds.js";

/** Requests in the order in which they came. */
function comeInOrder(many: number): InRound[] {
  return Array.from({ length: many }, (_, i) => ({ claim: { arrivedAt: i }, round: 0 }));
}
const roundsOf = (all: readonly InRound[]) => all.map(({ round }) => round);
const somebodyNew = { claim: { arrivedAt: 1000 }, round: 0 };

/** Requests of one caller, who has a line for themselves so far. */
function openRounds(many: number) {
  const rounds = new Rounds();
  const all = comeInOrder(many);
  for (const one of all) rounds.join("ada", one);
  const waiting = [...all];
  const leave = (at: number, leaving: Leaving) => {
    const one = all[at] as InRound;
    waiting.splice(waiting.indexOf(one), 1);
    rounds.leave("ada", one, leaving);
    if (leaving === Leaving.GOT_IN) rounds.reach(one, waiting[0]);
    return rounds.settle();
  };
  return { rounds, all, leave };
}

describe("the rounds of a line", () => {
  it("gives each request of a caller a round of its own, and everybody the same first one", () => {
    const { rounds, all } = openRounds(3);
    expect(roundsOf(all)).toEqual([1, 2, 3]);
    expect(rounds.roundFor("bob", somebodyNew)).toBe(1);
  });

  it("lets somebody new into the next round, like somebody who had a turn in this one", () => {
    const { rounds, leave } = openRounds(2);
    leave(0, Leaving.GOT_IN);
    expect(rounds.roundFor("bob", somebodyNew)).toBe(2);
    expect(rounds.roundFor("ada", somebodyNew)).toBe(3);
    leave(1, Leaving.GOT_IN);
    expect(rounds.roundFor("bob", somebodyNew)).toBe(3);
    expect(rounds.roundFor("ada", somebodyNew)).toBe(3);
  });

  it("isn't further than the one in front, when another one got in before it", () => {
    const { rounds, leave } = openRounds(4);
    leave(3, Leaving.GOT_IN);
    expect(rounds.roundFor("bob", somebodyNew)).toBe(2);
    leave(0, Leaving.GOT_IN);
    leave(2, Leaving.GOT_IN);
    expect(rounds.roundFor("bob", somebodyNew)).toBe(3);
  });

  it("puts one that comes back before the later ones of its caller", () => {
    const { rounds, all, leave } = openRounds(4);
    const second = all[1] as InRound;
    expect(leave(1, Leaving.MOVED)).toBe(false);
    expect(roundsOf(all)).toEqual([1, 2, 3, 4]);
    expect(rounds.roundFor("ada", second)).toBe(3);
    rounds.join("ada", second);
    expect(second.round).toBe(3);
    expect(rounds.settle()).toBe(true);
    expect(roundsOf(all)).toEqual([1, 3, 4, 5]);
  });

  it("gives the round of one that gave up to the next of its caller, and of one that got in to nobody", () => {
    const { rounds, all, leave } = openRounds(5);
    expect(leave(4, Leaving.GAVE_UP)).toBe(false);
    expect(leave(0, Leaving.GAVE_UP)).toBe(true);
    expect(roundsOf(all.slice(1, 4))).toEqual([1, 2, 3]);
    expect(leave(1, Leaving.GOT_IN)).toBe(false);
    expect(roundsOf(all.slice(2, 4))).toEqual([2, 3]);
    expect(rounds.roundFor("ada", somebodyNew)).toBe(4);
    leave(3, Leaving.GOT_IN);
    expect(rounds.roundFor("ada", somebodyNew)).toBe(3);
  });

  it("knows nothing of callers who no longer wait", () => {
    const { rounds, leave } = openRounds(3);
    expect(rounds.size).toBe(1);
    leave(0, Leaving.GAVE_UP);
    leave(1, Leaving.MOVED);
    leave(2, Leaving.GOT_IN);
    expect(rounds.size).toBe(0);
  });
});
