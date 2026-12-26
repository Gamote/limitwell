import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RememberedChecks } from "./remembered-checks.ts";

const SECOND_MS = 1000;
/** So many calls of a process that come one after the other share a key. */
const TOGETHER = 128;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
});
afterEach(() => {
  vi.useRealTimers();
});

function open() {
  const remembered = new RememberedChecks({ current: 1 }, (key) => key);
  let others = 0;
  const pass = (seconds: number) => {
    vi.advanceTimersByTime(seconds * SECOND_MS);
    // Another process fills a key whose first check never has an answer.
    const other = `other-${++others}`;
    remembered.begin(other, 1);
    remembered.begin(other, TOGETHER);
  };
  /** All keys that the next checks would delete. */
  const letGo = () => {
    const keys: string[] = [];
    for (let key = remembered.takeAnswered(); key !== undefined; key = remembered.takeAnswered())
      keys.push(key);
    return keys;
  };
  return { remembered, pass, letGo };
}

describe("a key that Redis can forget", () => {
  it("goes once, and only after the last of its checks has an answer", () => {
    const { remembered, letGo } = open();
    const [first, second] = [remembered.begin("p", 1), remembered.begin("p", 2)];
    remembered.begin("p", TOGETHER);
    remembered.end(first);
    expect(letGo()).toEqual([]);
    remembered.end(second);
    expect(letGo()).toEqual([first.key]);
  });

  it("stays while a check has no answer, however often another one is asked again", () => {
    const { remembered, letGo } = open();
    for (const number of [1, 2, TOGETHER]) remembered.begin("p", number);
    const again = [remembered.begin("p", 2), remembered.begin("p", 2)];
    for (const checks of again) remembered.end(checks);
    expect(letGo()).toEqual([]);
  });

  it("stays for a check without an answer when that of another one comes minutes late", () => {
    const { remembered, pass, letGo } = open();
    const slow = remembered.begin("p", 1);
    for (let i = 0; i < 2; i++) pass(121);
    remembered.begin("p", 2);
    remembered.begin("p", TOGETHER);
    remembered.end(slow);
    expect(letGo()).toEqual([]);
  });

  it("is never one where a check has just been remembered that was held back for minutes", () => {
    const { remembered, pass, letGo } = open();
    const asked = [0, 1, 2, 3, 4].map((key) => remembered.begin("p", key * TOGETHER + 1));
    for (const checks of asked) remembered.end(checks);
    for (let i = 0; i < 2; i++) pass(121);
    const { key } = remembered.begin("p", 2);
    expect(letGo()).not.toContain(key);
  });
});

describe("a check that never had an answer", () => {
  it.each([
    { what: "in the newest key", before: 0, behind: 2, after: [119] },
    { what: "in a key that is full", before: 0, behind: TOGETHER, after: [119] },
    { what: "again and again", before: 0, behind: TOGETHER, after: [119, 119, 119] },
    { what: "after a later one", before: TOGETHER, after: [117] },
  ])("is found where it was remembered, $what", ({ before, behind, after }) => {
    const { remembered, pass } = open();
    pass(125);
    remembered.begin("p", before);
    for (const seconds of [121, 4]) pass(seconds);
    const { key } = remembered.begin("p", 1);
    if (behind !== undefined) remembered.begin("p", behind);
    for (const seconds of after) {
      pass(seconds);
      expect(remembered.begin("p", 1).key).toBe(key);
    }
  });
});

/** `begin` answers the same object for as long as it knows where the checks of a process are remembered. */
describe("what the app keeps of the checks that Redis remembers", () => {
  it("goes of a full key two minutes after its last check, also without an answer", () => {
    const { remembered, pass } = open();
    const first = remembered.begin("p", 1);
    remembered.begin("p", TOGETHER);
    pass(121);
    expect(remembered.begin("p", 2)).not.toBe(first);
  });

  it("goes when so many limiters have used the store that most of them are closed", () => {
    const { remembered } = open();
    const first = remembered.begin("closed", 1);
    for (let i = 0; i < 9999; i++) remembered.begin(`process-${i}`, 1);
    expect(remembered.begin("closed", 2)).toBe(first);
    remembered.begin("one more", 1);
    expect(remembered.begin("closed", 3)).not.toBe(first);
  });
});
