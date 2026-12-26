import { expect, it } from "vitest";
import { concurrency, defineLimits, everyone, memory, rate, skip } from "../src/index.ts";
import { BreakableStore } from "./breakable-store.ts";
import { MINUTE, moveTimeByHand, pass } from "./moved-time.ts";
import { randomFrom } from "./random-from.ts";

moveTimeByHand();

/** More of them, for a longer look: `APPS=1000 pnpm exec vitest run random-turns --testTimeout=60000`. */
const APPS_IN_ONE_TEST = Number(process.env["APPS"] ?? 10);
const FLOOD = "flood";

interface Request {
  readonly caller: string;
  /** So many requests of its caller waited when it came, with itself. */
  readonly nth: number;
  letIn: boolean;
  isOver: boolean;
  /** How often others have got in since it came, by their name. */
  readonly passedBy: Map<string, number>;
}

/** One sends far more than all others, and in some apps new ones never stop coming. Answers with what went wrong. */
async function playApp(seed: number): Promise<readonly string[]> {
  const random = randomFrom(seed);
  const faults: string[] = [];
  const size = random.int(1, 4);
  const store = random.chance(0.5) ? new BreakableStore() : undefined;
  if (store !== undefined) store.answersAfterMs = random.int(0, 3);
  const wait = { waitUpTo: { minutes: 10 }, maxWaiting: { total: 1000 }, takeTurns: true };
  /** Each caller also has a limit of its own that lets wait, so requests go from line to line. */
  const hasOwn = random.chance(0.5);
  const [isCrowded, someLeave] = [random.chance(0.5), random.chance(0.5)];
  const ownWait = { waitUpTo: { minutes: 10 }, maxWaiting: { perCaller: 1000 } };
  const limits = defineLimits(
    {
      perUser: rate(100_000, { days: 1 }),
      own: concurrency(random.int(1, 3), { overLimit: ownWait }),
      model: random.chance(0.6)
        ? concurrency(size, { overLimit: wait })
        : rate(size, { milliseconds: 20 }, { burst: size, overLimit: wait }),
    },
    { store: store ?? memory(), log: () => undefined },
  );
  const requests: Request[] = [];
  const isWaiting = ({ letIn, isOver }: Request) => !letIn && !isOver;
  const ask = async (caller: string) => {
    const nth = requests.filter((one) => one.caller === caller && isWaiting(one)).length + 1;
    const request = { caller, nth, letIn: false, isOver: false, passedBy: new Map() };
    requests.push(request);
    const leaving = new AbortController();
    if (someLeave && random.chance(0.2))
      void wakeAfter(random.int(1, 100)).then(() => {
        leaving.abort();
        request.isOver = true;
      });
    const held = await limits.hold(
      { perUser: caller, own: hasOwn ? caller : skip, model: everyone },
      { signal: leaving.signal },
    );
    request.isOver = !held.ok;
    if (!held.ok) return;
    request.letIn = true;
    const earlier = requests.slice(0, requests.indexOf(request));
    // A store that takes its time answers for some at once, and those get in together.
    if (store === undefined && earlier.some((one) => one.caller === caller && isWaiting(one)))
      faults.push(`${seed}: one of ${caller} got in before an earlier one of the same caller`);
    // Who leaves gives the turn to the next one of the same caller, and that one may have come later.
    const isStrict = store === undefined && !hasOwn && !someLeave;
    const passed = earlier.find((one) => one.caller !== caller && one.nth === 1 && isWaiting(one));
    if (isStrict && passed !== undefined)
      faults.push(`${seed}: ${caller} got in before ${passed.caller}, who came earlier`);
    for (const other of requests) {
      // At a limit of its own a caller can wait while others have many turns.
      if (hasOwn || other.caller === caller || !isWaiting(other)) continue;
      const times = (other.passedBy.get(caller) ?? 0) + 1;
      other.passedBy.set(caller, times);
      // Everybody has a turn in each round, and its own caller may have had one in this round already.
      if (times > other.nth + 1 + (store === undefined ? 0 : size))
        faults.push(
          `${seed}: ${caller} got in ${times} times while the ${other.nth}. of ${other.caller} waited`,
        );
    }
    await wakeAfter(random.int(1, 30));
    await held.end();
  };
  for (let step = 0; step < 200 && faults.length === 0; step++) {
    if (random.chance(0.6)) void ask(FLOOD);
    if (random.chance(0.4)) void ask(`user ${random.int(1, 5)}`);
    if (isCrowded && random.chance(0.7)) void ask(`new ${step}`);
    await pass(random.int(1, 10));
  }
  await pass(5 * MINUTE);
  if (requests.some(isWaiting)) faults.push(`${seed}: somebody waits although there is room`);
  await limits.close({ within: { seconds: 0 } });
  return faults;
}

const wakeAfter = (ms: number) => new Promise((done) => setTimeout(done, ms));

it.each([1, 2, 3])(
  "lets nobody pass who has had more turns, in random apps from %i on",
  async (first) => {
    const faults: string[] = [];
    for (let i = 0; i < APPS_IN_ONE_TEST; i++)
      faults.push(...(await playApp(first * 1_000_000 + i)));
    expect(faults).toEqual([]);
  },
);
