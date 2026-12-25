import { describe, expect, it } from "vitest";
import type { ClaimPart } from "../claims/claim.js";
import { LimitKind } from "../limits/limit.js";
import { checkSettings } from "../limits/settings.js";
import type { StoreLimit, StoreLimitAnswer } from "../stores/store.js";
import { Line, type Waiter } from "./line.js";
import { Leaving } from "./rounds.js";

const NOW = 1000;
/** 10 units in 10 seconds, counted exactly. */
const limit: StoreLimit = {
  kind: LimitKind.RATE,
  limiter: "app",
  name: "tokens",
  key: "tokens",
  units: 4,
  size: 10,
  microsecondsPerUnit: 1_000_000,
  countsForMs: 10_000,
  groupMs: 0,
  tellFrees: true,
  enforced: true,
};
const atPace: StoreLimit = { ...limit, countsForMs: 0, tellFrees: false };
const settings = checkSettings(LimitKind.RATE, 10, { seconds: 10 }, undefined);

function createPart(units: number, of = limit): ClaimPart {
  const asked = { ...of, units };
  return {
    name: "tokens",
    settings,
    givenCaller: "ada",
    caller: "ada",
    isNamed: true,
    isEveryone: false,
    foundBy: undefined,
    cost: units,
    limit: asked,
    here: asked,
    hasOwnNumberHere: false,
  };
}

/** Somebody who needs so many units, and came at this time. */
function comes(units: number, arrivedAt = NOW, of = limit): Waiter {
  const claim = {
    parts: [createPart(units, of)],
    namedBefore: [],
    route: undefined,
    arrivedAt,
    askedAt: arrivedAt,
    holding: undefined,
    mustNotWait: undefined,
    hasLeft: undefined,
    sent: undefined,
    lastCheck: undefined,
    charge: undefined,
    hasWaited: true,
    isOver: false,
    storeMs: 0,
  };
  return {
    claim,
    round: 0,
    line: undefined,
    asksFor: undefined,
    isAnswerOld: false,
    unitsUnderWay: 0,
    unjudgedUntil: undefined,
    cancelTimeout: undefined,
    looksUntil: 0,
    letIn: () => undefined,
    fail: () => undefined,
    refuse: () => undefined,
  };
}

function openLine(...waiters: readonly Waiter[]): Line {
  const line = new Line(createPart(1));
  for (const waiter of waiters) line.add(waiter, line.waiters.length, undefined);
  return line;
}

/** Nothing is left, and so many units come free after so many milliseconds. */
function full(...frees: NonNullable<StoreLimitAnswer["frees"]>[number][]): StoreLimitAnswer {
  return { room: false, charged: false, left: 0, fullAgainMs: 0, mark: "", frees };
}

const free = (left: number): StoreLimitAnswer => ({
  room: true,
  charged: false,
  left,
  fullAgainMs: 0,
  mark: "",
});

describe("those who ask next", () => {
  it("are as many as there is room for, beside those who ask already", () => {
    const [first, second, third] = [comes(2), comes(3), comes(4)];
    const line = openLine(first, second, third);
    line.beginQuestion(first);
    line.hear(free(8), NOW);
    expect(line.findNext(10)).toEqual([second]);
  });

  it("aren't those behind one that has just been told to wait and needs more", () => {
    const [first, second] = [comes(4), comes(1)];
    const line = openLine(first, second);
    line.beginQuestion(first);
    // What it asked for is over, but not everything that comes with its answer.
    first.asksFor = line;
    line.endQuestion(first);
    line.hear(free(3), NOW);
    expect(line.findNext(10)).toEqual([]);
  });

  it("are nobody while the store says that there is no room, whatever is left", () => {
    const line = openLine(comes(1), comes(1));
    line.hear({ ...free(6), room: false }, NOW);
    expect(line.findNext(10)).toEqual([]);
  });

  it("are known after an entry without another question, when there is room for them beside those who ask", () => {
    const [first, second] = [comes(4), comes(1)];
    const line = openLine(first, second);
    line.beginQuestion(first);
    line.hearAfterEntry(limit, free(5), NOW);
    expect([line.mustAskAgain, line.findNext(10)]).toEqual([false, [second]]);
  });

  it("are no more than may ask at once", () => {
    const [first, second] = [comes(1), comes(1)];
    const line = openLine(first, second);
    line.hear(free(6), NOW);
    expect(line.findNext(1)).toEqual([first]);
  });

  it("find free what nobody asks for any more, once", () => {
    const [first, second] = [comes(4), comes(1)];
    const line = openLine(first, second);
    line.beginQuestion(first);
    line.hear(free(10), NOW);
    expect(line.free).toBe(6);
    line.endQuestion(first);
    line.remove(first, Leaving.GAVE_UP);
    line.hear(free(10), NOW);
    expect(line.free).toBe(10);
  });
});

describe("those who came while nobody knew the times", () => {
  it("are too late when their turn comes after their time, and take nothing from those behind them", () => {
    const line = openLine(comes(4));
    const [tooLate, alsoTooLate, inTime, behindIt] = [comes(4), comes(2), comes(2), comes(6)];
    for (const [waiter, until] of [
      [tooLate, 2500],
      [alsoTooLate, 3000.9],
      [inTime, 3001],
      [behindIt, 5000],
    ] as const)
      line.add(waiter, line.waiters.length, until);
    line.forecast.hear(full([1000, 4], [2000, 6]), limit, true, NOW);
    expect(line.takeLate(NOW)).toEqual([
      { waiter: tooLate, waitMs: 2000 },
      { waiter: alsoTooLate, waitMs: 2000 },
      { waiter: behindIt, waitMs: 11_000 },
    ]);
  });

  it("are found also in front of others whose time was known", () => {
    const line = openLine(comes(4, NOW + 1));
    const first = comes(4);
    line.add(first, 0, 1500);
    line.forecast.hear(full([1000, 4], [5000, 6]), limit, true, NOW);
    expect(line.takeLate(NOW)).toEqual([{ waiter: first, waitMs: 1000 }]);
  });

  it("are judged at a pace by the time of the one in front", () => {
    const line = openLine(comes(4, NOW, atPace));
    const late = comes(4, NOW, atPace);
    line.add(late, 1, 3000);
    line.forecast.hear({ ...full(), fullAgainMs: 10_000 }, atPace, true, NOW);
    line.roomAt = 2500;
    expect(line.takeLate(NOW)).toEqual([{ waiter: late, waitMs: 5500 }]);
  });

  it("are looked for as long as there are any, and only then", () => {
    const line = openLine(comes(4));
    const leaves = comes(1);
    line.add(leaves, 1, 5000);
    line.remove(leaves, Leaving.GAVE_UP);
    expect(line.mustJudge).toBe(false);
    const late = comes(6);
    line.add(late, 1, 1500);
    line.forecast.hear(full([1000, 4], [2000, 6]), limit, true, NOW);
    expect(line.takeLate(NOW)).toHaveLength(1);
    line.remove(late, Leaving.GAVE_UP);
    line.add(comes(1), 1, 5000);
    expect(line.mustJudge).toBe(true);
  });
});

describe("the turn of a new one", () => {
  const first = () => comes(4);

  it.each<{ what: string; change: (line: Line) => void; ahead: number; size?: number; at: number }>(
    [
      { what: "nothing", change: () => undefined, ahead: 1, at: 3000 },
      {
        what: "somebody who goes to the end",
        change: (line) => line.add(comes(4), 1, undefined),
        ahead: 2,
        at: 12_000,
      },
      {
        what: "somebody who goes to the front",
        change: (line) => line.add(comes(4), 0, undefined),
        ahead: 2,
        at: 12_000,
      },
      {
        what: "somebody who leaves",
        change: (line) => line.front && line.remove(line.front, Leaving.GAVE_UP),
        ahead: 0,
        at: 2000,
      },
      {
        what: "another answer",
        change: (line) => line.forecast.hear(full([5000, 10]), limit, true, NOW),
        ahead: 1,
        at: 6000,
      },
      {
        what: "two who go to the front and don't fit together",
        change: (line) => {
          line.add(comes(4), 0, undefined);
          line.add(comes(4), 0, undefined);
        },
        ahead: 3,
        at: 13_000,
      },
      { what: "a larger size", change: () => undefined, ahead: 1, size: 20, at: NOW },
      {
        what: "a place in the middle",
        change: (line) => {
          line.add(comes(4), 1, undefined);
          line.turnBehind(2, limit, NOW);
        },
        ahead: 1,
        at: 3000,
      },
    ],
  )("is worked out anew after $what", ({ change, ahead, size = limit.size, at }) => {
    const line = openLine(first());
    line.forecast.hear(full([1000, 4], [2000, 6]), limit, true, NOW);
    expect(line.turnBehind(1, limit, NOW)).toBe(3000);
    change(line);
    expect(line.turnBehind(ahead, { ...limit, size }, NOW)).toBe(at);
  });
});

describe("the turns at a pace", () => {
  it("come after all who stand ahead, wherever in the line that is", () => {
    const line = openLine(comes(1), comes(2), comes(3), comes(4));
    line.forecast.hear({ ...full(), fullAgainMs: 10_000 }, atPace, true, NOW);
    line.roomAt = 2000;
    // A second for each unit after the first one.
    expect([0, 1, 2, 3, 4].map((ahead) => line.turnBehind(ahead, atPace, NOW))).toEqual([
      2000, 6000, 8000, 11_000, 15_000,
    ]);
  });
});

describe("a large request in front", () => {
  const openWork: StoreLimit = { ...limit, kind: LimitKind.CONCURRENCY, countsForMs: 0 };
  const noRoom = (left: number): StoreLimitAnswer => ({ ...free(left), room: false });

  it("is the only one that may ask, however long there is room for those behind it", () => {
    const [large, small] = [comes(8), comes(1)];
    const line = openLine(large, small);
    for (const at of [NOW, NOW + 60_000]) {
      line.hear(noRoom(3), at);
      expect(line.findNext(10)).toEqual([]);
    }
    line.hear(free(8), NOW + 60_000);
    expect(line.findNext(10)).toEqual([large]);
    line.hear(free(9), NOW + 60_000);
    expect(line.findNext(10)).toEqual([large, small]);
  });

  it("leaves only the rest to somebody new, and nothing to anybody while it doesn't fit", () => {
    const line = openLine(comes(8), comes(3));
    const somebodyNew = comes(1, NOW + 1400);
    for (const left of [4, 8, 11]) expect(line.hasRoomFor(somebodyNew, left)).toBe(false);
    expect(line.hasRoomFor(somebodyNew, 12)).toBe(true);
  });

  it("goes on holding when it has moved up behind another one", () => {
    const [first, large, small] = [comes(8), comes(8), comes(1)];
    const line = openLine(first, large, small);
    line.remove(first, Leaving.GOT_IN);
    line.hearAfterEntry(openWork, { ...free(3), charged: true }, NOW);
    expect(line.findNext(10)).toEqual([]);
  });
});

describe("a line where callers take turns", () => {
  const overLimit = { waitUpTo: { minutes: 1 }, maxWaiting: { total: 1000 }, takeTurns: true };
  const part = {
    ...createPart(1),
    isEveryone: true,
    settings: checkSettings(LimitKind.RATE, 10, { seconds: 10 }, { overLimit }),
  };
  /** How often the line has read when somebody came, which it does to compare two of them. */
  let arrivalsRead = 0;

  /** A request of this caller, which came at this time. */
  function asks(caller: string, units: number, arrivedAt: number): Waiter {
    const waiter = comes(units);
    const claim = {
      ...waiter.claim,
      parts: [{ ...part, limit: { ...limit, units } }],
      namedBefore: [{ name: "perUser", caller, isEveryone: false }],
      get arrivedAt() {
        arrivalsRead++;
        return arrivedAt;
      },
    };
    return { ...waiter, claim };
  }

  interface Needs {
    /** What each of them needs, or 1. */
    readonly units?: readonly number[];
    readonly unjudgedUntil?: number;
  }

  /** The requests of these callers, one after the other. */
  function openTurns(callers: readonly string[], { units = [], unjudgedUntil }: Needs = {}) {
    const line = new Line(part);
    const waiters = callers.map((caller, at) => {
      const waiter = asks(caller, units[at] ?? 1, at);
      const place = line.placeFor(waiter);
      waiter.line = line;
      line.add(waiter, place, unjudgedUntil);
      return waiter;
    });
    return { line, waiters, order: () => line.waiters.map((one) => waiters.indexOf(one)) };
  }

  it.each<{ callers: string; giveUp: readonly number[]; order: readonly number[] }>([
    { callers: "ada ada bob ada bob", giveUp: [], order: [0, 2, 1, 4, 3] },
    { callers: "ada ada bob ada bob", giveUp: [0], order: [1, 2, 3, 4] },
    { callers: "ada ada bob ada bob", giveUp: [0, 1], order: [2, 3, 4] },
    { callers: "ada ada ada bob bob", giveUp: [1], order: [0, 3, 2, 4] },
    { callers: "bob ada ada bob", giveUp: [0, 1], order: [2, 3] },
    { callers: "cy bob ada ada bob", giveUp: [1, 2], order: [0, 3, 4] },
  ])("gives each turn to the next one of $callers when $giveUp give up", (scene) => {
    const { line, waiters, order } = openTurns(scene.callers.split(" "));
    for (const at of scene.giveUp) line.remove(waiters[at] as Waiter, Leaving.GAVE_UP);
    // Whoever is in front asks the store before anybody looks at the whole order.
    expect(line.front).toBe(waiters[scene.order[0] as number]);
    expect(order()).toEqual(scene.order);
  });

  /** The first one stands in the first round, "ada 3" in the second one now, and "bob 2" behind it, who came later. */
  function giveUpInTheMiddle(needs?: Needs) {
    const { line, waiters, order } = openTurns(["ada", "ada", "ada", "bob", "bob"], needs);
    line.remove(waiters[1] as Waiter, Leaving.GAVE_UP);
    return { line, waiters, order };
  }

  it("knows its order again when somebody new looks for a place in it", () => {
    const { line, waiters } = giveUpInTheMiddle();
    const [bob] = waiters.slice(-1) as [Waiter];
    line.remove(bob, Leaving.GAVE_UP);
    bob.line = undefined;
    expect(line.placeFor(bob)).toBe(3);
  });

  it("knows its order again when somebody gets in", () => {
    const { line, waiters, order } = giveUpInTheMiddle();
    for (const at of [0, 3]) line.remove(waiters[at] as Waiter, Leaving.GOT_IN);
    expect(line.front).toBe(waiters[2]);
    expect(order()).toEqual([2, 4]);
  });

  it("knows its order again when somebody asks for their turn", () => {
    const { line, waiters } = giveUpInTheMiddle();
    line.forecast.hear(full([1000, 1], [2000, 1], [3000, 1], [4000, 7]), limit, true, NOW);
    expect(line.turnFor(waiters[4] as Waiter, { ...limit, units: 1 }, NOW)).toBe(5000);
  });

  it("knows its order again when it says who asks next", () => {
    const { line, waiters } = giveUpInTheMiddle();
    line.free = 3;
    const next = line.findNext(10);
    expect(next.map((waiter) => waiters.indexOf(waiter))).toEqual([0, 3, 2]);
  });

  it("knows its order again when it looks for somebody who stands ahead", () => {
    // This one of Bob belongs between his two, and so right behind "ada 3", the only one that needs as little.
    const between = asks("bob", 1, 3.5);
    const units = [2, 2, 1, 2, 2];
    expect(giveUpInTheMiddle({ units }).line.hasEarlier(between)).toBe(true);
    expect(giveUpInTheMiddle({ units }).line.hasRoomFor(between, 5)).toBe(false);
  });

  it("knows its order again when it says for whom it gets too late", () => {
    const { line, waiters } = giveUpInTheMiddle({ unjudgedUntil: NOW + 3500 });
    line.forecast.hear(full([1000, 1], [2000, 1], [3000, 1], [4000, 7]), limit, true, NOW);
    expect(line.takeLate(NOW)).toEqual([{ waiter: waiters[4], waitMs: 4000 }]);
  });

  it("doesn't go through all who wait for each one whose time is over", () => {
    const callers = Array.from({ length: 1000 }, (_, i) => `user ${i % 10}`);
    const { line, waiters } = openTurns(callers);
    arrivalsRead = 0;
    for (const waiter of waiters) {
      line.turnFor(waiter, part.limit, NOW);
      line.remove(waiter, Leaving.GAVE_UP);
    }
    expect(line.front).toBeUndefined();
    expect(arrivalsRead).toBeLessThan(50 * callers.length);
  });
});
