import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  Burst,
  concurrency,
  type Decision,
  defineLimits,
  everyone,
  type Notice,
  rate,
  StoreDown,
  skip,
} from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { HOUR, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";
import { type Random, randomFrom } from "./random-from.ts";

moveTimeByHand();

/** More of them, for a longer look: `APPS=100 pnpm exec vitest run both-ways-to-store --testTimeout=60000`. */
const APPS_IN_ONE_TEST = Number(process.env["APPS"] ?? 4);

beforeEach(() => {
  // How much later a stranger may come again is drawn by lot.
  vi.spyOn(Math, "random").mockReturnValue(0.4);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * A limit with a number is put together once, and with a function that always answers the same by each request. Beside the
 * functions every caller has a signal, and could leave until the answer is there.
 */
const Written = { AS_NUMBERS: "AS_NUMBERS", AS_FUNCTIONS: "AS_FUNCTIONS" } as const;
type Written = (typeof Written)[keyof typeof Written];

interface Settings {
  readonly size: number;
  readonly periodMs: number;
  readonly burst: number | typeof Burst.WHOLE_LIMIT | undefined;
  readonly whenStoreDown: StoreDown | { readonly countInProcess: number };
}

type Who = Readonly<Record<string, unknown>>;
interface Answer {
  readonly ok: boolean;
  readonly limits: unknown;
}
interface Held extends Answer {
  readonly reason?: string;
  end?(): Promise<void>;
}

/** How an app in plain JavaScript asks. */
interface PlainLimits {
  take(who: Who, options?: { signal: AbortSignal }): Promise<Answer>;
  run(who: Who, work: () => unknown, options?: { signal: AbortSignal }): Promise<Answer>;
  hold(who: Who, options?: { signal: AbortSignal }): Promise<Held>;
  pause(who: Who, time: { milliseconds: number }): Promise<void>;
  reset(who: Who): Promise<boolean>;
  inspect(who: Who): Promise<unknown>;
  close(options: { within: { seconds: number } }): Promise<void>;
}

type Question = (limits: PlainLimits) => Promise<unknown>;

function defined<Options extends object>(options: Options): Options {
  const given = Object.entries(options).filter(([, value]) => value !== undefined);
  return Object.fromEntries(given) as Options;
}

function openApp(written: Written, all: Readonly<Record<string, Settings>>, isObserved: boolean) {
  const store = new BreakableStore();
  const decisions: { readonly heardAt: number; readonly made: Decision }[] = [];
  const notices: { readonly heardAt: number; readonly notice: Notice }[] = [];
  const isNumber = written === Written.AS_NUMBERS;
  const rates = Object.entries(all).map(([name, { size, periodMs, ...rest }]) => {
    // Their types tell the options beside a number from those beside a function, and here they are either.
    const options = defined(rest) as { burst: 1 };
    const period = { milliseconds: periodMs };
    const limit = isNumber
      ? rate(size, period, options)
      : rate(() => size, period, { ...options, fallback: size });
    return [name, limit];
  });
  const limits = defineLimits(
    {
      ...Object.fromEntries(rates),
      open: isNumber ? concurrency(3) : concurrency(() => 3, { fallback: 3 }),
    },
    {
      store,
      log: (notice) => void notices.push({ heardAt: Date.now(), notice }),
      observe: isObserved
        ? [{ decision: (made) => void decisions.push({ heardAt: Date.now(), made }) }]
        : [],
    },
  ) as unknown as PlainLimits;
  const mayLeave = () => (isNumber ? undefined : { signal: new AbortController().signal });
  const asked: PlainLimits = {
    ...limits,
    take: (who, options = mayLeave()) => limits.take(who, options),
    hold: (who, options = mayLeave()) => limits.hold(who, options),
  };
  /** What was asked, but for the name of the process, which each app draws for itself. */
  const readAsked = () => store.checks.map(({ process: _, ...check }) => check);
  return { limits: asked, store, decisions, notices, readAsked };
}

type App = ReturnType<typeof openApp>;

/** Asks both apps the same at the same moments, over stores that break in the same way, and compares all that they say. */
class BothWays {
  readonly #random: Random;
  readonly #apps: readonly [App, App];
  /** What each has answered, in the order in which it was asked. */
  readonly #answers: [Promise<unknown>[], Promise<unknown>[]] = [[], []];

  constructor(seed: number) {
    const random = randomFrom(seed);
    this.#random = random;
    const draw = (): Settings => ({
      size: random.pick(1, 2, 3, 7, 20, 150),
      periodMs: random.pick(SECOND, 7 * SECOND, MINUTE, HOUR),
      burst: random.pick<Settings["burst"]>(undefined, undefined, 1, 5, Burst.WHOLE_LIMIT),
      whenStoreDown: random.pick<Settings["whenStoreDown"]>(
        { countInProcess: 1 },
        { countInProcess: 4 },
        ...Object.values(StoreDown),
      ),
    });
    const all = { calls: draw(), mails: draw() };
    const isObserved = random.chance(0.7);
    this.#apps = [
      openApp(Written.AS_NUMBERS, all, isObserved),
      openApp(Written.AS_FUNCTIONS, all, isObserved),
    ];
  }

  async run(): Promise<void> {
    for (let step = 0; step < 150; step++) {
      this.#changeNetwork();
      const questions = this.#drawQuestions();
      for (const question of questions) this.#askBoth(question);
      await this.#moveTime();
    }
    for (const { store } of this.#apps)
      Object.assign(store, { network: Network.UP, answersAfterMs: 200 });
    await pass(MINUTE);
    for (const caller of ["ada", "bob", "cy"])
      this.#askBoth((limits) => limits.inspect({ calls: caller, mails: caller, open: caller }));
    await pass(SECOND);
    // Closed while they are on their way.
    for (const question of this.#drawQuestions()) this.#askBoth(question);
    for (const { limits } of this.#apps) void limits.close({ within: { seconds: 0 } });
    await pass(MINUTE);
    const [answers, expected] = await Promise.all(this.#answers.map((all) => Promise.all(all)));
    expect(answers).toStrictEqual(expected);
    const [one, other] = this.#apps;
    expect(sort(one.decisions)).toEqual(sort(other.decisions));
    expect(sort(one.notices)).toEqual(sort(other.notices));
    expect(one.readAsked()).toEqual(other.readAsked());
  }

  #changeNetwork(): void {
    const random = this.#random;
    const isWorse = random.chance(0.05);
    const isWell = random.chance(0.2);
    const answersAfterMs = random.pick(0, 0, 1, 200, 499, 501, 900);
    for (const { store } of this.#apps) {
      if (isWell) store.network = Network.UP;
      if (isWell || isWorse) store.answersAfterMs = isWell ? 0 : answersAfterMs;
    }
    if (!isWorse) return;
    const network = random.pick(...Object.values(Network));
    for (const { store } of this.#apps) store.network = network;
  }

  async #moveTime(): Promise<void> {
    const random = this.#random;
    await pass(random.pick(1, 1, 2, random.int(1, 300), random.int(1, 9) * SECOND));
  }

  #askBoth(question: Question): void {
    for (const [at, { limits }] of this.#apps.entries())
      this.#answers[at]?.push(question(limits).then((answer) => answer, String));
  }

  /**
   * Several at once are all of one kind, and none of them leaves. They hear of their answers, or that these are lost, in
   * an order that depends on the way, and in this order the process counts them itself.
   */
  #drawQuestions(): readonly Question[] {
    const random = this.#random;
    if (random.chance(0.2)) return [this.#drawOther()];
    if (random.chance(0.2)) return [this.#drawForItself()];
    const isWork = random.chance(0.3);
    const several = random.pick(1, 1, 2, 5);
    return Array.from({ length: several }, () => this.#drawSimple(isWork));
  }

  #drawSimple(isWork: boolean): Question {
    const who = this.#drawWho(this.#drawCaller);
    if (!isWork) return (limits) => limits.take(who).then(copy);
    const open = this.#drawCaller();
    const lastsMs = this.#random.pick(0, 1, 100, 600, 20 * SECOND);
    return (limits) => limits.hold({ ...who, open }).then(endAfter(lastsMs));
  }

  #drawForItself(): Question {
    const random = this.#random;
    const [who, open] = [this.#drawWho(this.#drawCaller), this.#drawCaller()];
    const [ms, lastsMs] = [random.pick(0, 1, 499, 500, 5000), random.pick(1, 600)];
    return random.pick<Question>(
      (limits) => limits.take(who, leavesAfter(ms)).then(copy),
      (limits) => limits.take(who).then(() => "nobody looks at it"),
      (limits) => limits.hold({ open }, leavesAfter(ms)).then(endAfter(lastsMs)),
      (limits) => limits.run({ open, ...who }, () => ms, leavesAfter(ms)).then(copy),
    );
  }

  #drawOther(): Question {
    const random = this.#random;
    const who = this.#drawWho(() => random.pick<unknown>("ada", "bob", 7, "7", ""));
    const nobody = random.pick("user:undefined", "", undefined);
    const ms = random.pick(1, 500, 5000);
    return random.pick<Question>(
      (limits) => limits.pause({ calls: "ada" }, { milliseconds: ms }),
      (limits) => limits.reset(who),
      (limits) => limits.inspect(who),
      (limits) => limits.hold({ ...who, open: { id: "ada" } }).then(endAfter(ms)),
      (limits) => limits.take({ ...who, calls: nobody }).then(copy),
    );
  }

  readonly #drawCaller = () =>
    this.#random.pick<unknown>("ada", "ada", "ada", "bob", "bob", "cy", skip, everyone);

  #drawWho(draw: () => unknown): Who {
    const [calls, mails] = [draw(), draw()];
    return this.#random.pick<Who>({ calls }, { mails }, { calls, mails }, { mails, calls });
  }
}

function leavesAfter(ms: number): { readonly signal: AbortSignal } {
  const caller = new AbortController();
  setTimeout(() => caller.abort(), ms);
  return { signal: caller.signal };
}

/** What happens in one moment is told in an order that depends on the way. */
function sort<Item>(items: readonly Item[]): readonly Item[] {
  const texts = new Map(items.map((item) => [item, JSON.stringify(item)]));
  return items.toSorted((one, other) => {
    const [text = "", otherText = ""] = [texts.get(one), texts.get(other)];
    return text < otherText ? -1 : Number(text > otherText);
  });
}

/** Looking at `ok` tells the library that somebody has looked. */
function copy(answer: Answer): unknown {
  return { ...answer };
}

function endAfter(ms: number) {
  return async (held: Held): Promise<unknown> => {
    setTimeout(() => void held.end?.(), ms);
    const { ok, reason, limits } = held;
    return { ok, reason, limits };
  };
}

it.each(Array.from({ length: 10 }, (_, i) => i * 1000))(
  "nobody can tell which way a request took to a store, however that fails: seeds from %i",
  async (first) => {
    for (let i = 0; i < APPS_IN_ONE_TEST; i++)
      await new BothWays(first + i).run().catch((error: unknown) => {
        throw new Error(`with seed ${first + i}`, { cause: error });
      });
  },
);
