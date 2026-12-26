import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Block,
  Burst,
  concurrency,
  type Decision,
  defineLimits,
  everyone,
  failures,
  memory,
  type Notice,
  type Override,
  rate,
  type Store,
  skip,
} from "../src/index.ts";
import { DAY, HOUR, MINUTE, moveTimeByHand, pass, SECOND } from "./moved-time.ts";
import { type Random, randomFrom } from "./random-from.ts";

moveTimeByHand();

/** More of them, for a longer look: `LINES=100 pnpm exec vitest run both-ways --testTimeout=60000`. */
const APPS_IN_ONE_TEST = Number(process.env["LINES"] ?? 4);
const LONG = "a name of more than sixty-four letters is hashed, wherever it is counted";

beforeEach(() => {
  // How much later a stranger may come again is drawn by lot.
  vi.spyOn(Math, "random").mockReturnValue(0.4);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** A limit with a number is put together once, and a request at it alone is counted at once. With a function that always answers the same, each request puts it together. */
const Written = { AS_NUMBERS: "AS_NUMBERS", AS_FUNCTIONS: "AS_FUNCTIONS" } as const;
type Written = (typeof Written)[keyof typeof Written];

interface Size {
  readonly size: number;
  readonly periodMs: number;
  readonly burst?: number | typeof Burst.WHOLE_LIMIT | undefined;
  readonly block?: Block | undefined;
}

type Who = Readonly<Record<string, unknown>>;
interface Answer {
  readonly ok: boolean;
  readonly reason?: string;
  readonly limits: unknown;
}

/** How an app in plain JavaScript asks. */
interface PlainLimits {
  take(who: Who, options?: { signal: AbortSignal }): Promise<Answer>;
  run(who: Who, work: () => unknown, options?: { failed: () => boolean }): Promise<Answer>;
  hold(who: Who): Promise<Answer & { end?(): Promise<void> }>;
  pause(who: Who, time: { milliseconds: number }): Promise<void>;
  reset(who: Who): Promise<boolean>;
  inspect(who: Who): Promise<Readonly<Record<string, { readonly left: number }>>>;
  close(options: { within: { seconds: number } }): Promise<void>;
}

interface AppOptions {
  readonly calls?: Size;
  readonly mails?: Size;
  readonly maxCallers?: number;
  /** Default: one of its own, for `maxCallers`. */
  readonly store?: Store;
  readonly isObserved?: boolean;
  /** Called wherever the library calls a function of the app, with the name of the place. */
  readonly whenCalled?: (place: Place) => void;
}

type Place = (typeof PLACES)[number];
interface Moment {
  readonly at: number;
}

const HUNDRED: Size = { size: 100, periodMs: MINUTE };

function openApp(
  written: Written,
  {
    calls = HUNDRED,
    mails = HUNDRED,
    maxCallers = 1000,
    store = memory({ maxCallers }),
    isObserved = true,
    whenCalled = () => undefined,
  }: AppOptions = {},
) {
  const decisions: (Decision & Moment)[] = [];
  const notices: (Notice & Moment)[] = [];
  const limit = ({ size, periodMs, burst, block }: Size) => {
    const period = { milliseconds: periodMs };
    // Their types tell a burst for a number from one for a function, and here it is either.
    const options = {
      ...(burst === undefined ? {} : { burst }),
      ...(block === undefined ? {} : { block }),
    } as { burst: 1 };
    return written === Written.AS_NUMBERS
      ? rate(size, period, options)
      : rate(() => size, period, { ...options, fallback: size });
  };
  const observer = {
    decision: (made: Decision) => {
      decisions.push({ ...made, at: performance.now() });
      whenCalled("decision");
    },
    ended: () => whenCalled("ended"),
  };
  const limits = defineLimits(
    {
      calls: limit(calls),
      mails: limit(mails),
      open: concurrency(2),
      sized: rate(
        () => {
          whenCalled("size");
          return 1000;
        },
        { minutes: 1 },
        { fallback: 1000 },
      ),
      attempts: failures(1000, { minutes: 1 }),
    },
    {
      store,
      log: (notice) => {
        notices.push({ ...notice, at: performance.now() });
        whenCalled("log");
      },
      observe: isObserved ? [observer] : [],
      override: (): Override | undefined => {
        whenCalled("override");
        return undefined;
      },
    },
  ) as unknown as PlainLimits;
  return { limits, decisions, notices };
}

type App = ReturnType<typeof openApp>;

/** Asks both apps the same at the same moments, and compares everything that they say. */
class BothWays {
  readonly #random: Random;
  readonly #apps: readonly [App, App];
  /** What each has answered, in the order in which it was asked. */
  readonly #answers: [Promise<unknown>[], Promise<unknown>[]] = [[], []];

  constructor(seed: number) {
    const random = randomFrom(seed);
    this.#random = random;
    const drawSize = (): Size => ({
      size: random.pick(1, 2, 3, 7, 20, 150),
      periodMs: random.pick(SECOND, 7 * SECOND, MINUTE, HOUR),
      burst: random.pick<Size["burst"]>(undefined, undefined, 1, 5, Burst.WHOLE_LIMIT),
    });
    const mails = drawSize();
    const block = { for: { milliseconds: mails.periodMs } };
    const longerBlock = { ...block, upTo: { milliseconds: 5 * mails.periodMs } };
    const options: AppOptions = {
      calls: drawSize(),
      // Not at `calls`, which is paused: a limit with a block can't be.
      mails: { ...mails, block: random.pick<Size["block"]>(undefined, block, longerBlock) },
      maxCallers: random.pick(2, 3, 5, 1000),
      isObserved: random.chance(0.5),
    };
    this.#apps = [openApp(Written.AS_NUMBERS, options), openApp(Written.AS_FUNCTIONS, options)];
  }

  async run(): Promise<void> {
    for (let step = 0; step < 150; step++) {
      const atOnce = this.#random.pick(1, 1, 2, 5);
      for (let i = 0; i < atOnce; i++) this.#askBoth(atOnce === 1);
      await this.#compare();
      await this.#moveTime();
    }
    const [one, other] = this.#apps;
    expect(byMoment(one.decisions)).toEqual(byMoment(other.decisions));
    expect(byMoment(one.notices)).toEqual(byMoment(other.notices));
    const closed = this.#apps.map(({ limits }) => limits.close({ within: { seconds: 0 } }));
    await pass(MINUTE);
    await Promise.all(closed);
  }

  async #compare(): Promise<void> {
    const [one, other] = await Promise.all(
      this.#answers.map((answers) => Promise.all(answers.splice(0))),
    );
    expect(one).toStrictEqual(other);
  }

  async #moveTime(): Promise<void> {
    const random = this.#random;
    await pass(random.pick(0, 0, 1, random.int(1, 300), random.int(1, 9) * SECOND));
    const jump = random.pick(-1, -900, -40 * SECOND, 40 * SECOND, HOUR, DAY);
    if (random.chance(0.05)) vi.setSystemTime(Date.now() + jump);
  }

  #askBoth(isAlone: boolean): void {
    const question = this.#drawQuestion(isAlone);
    for (const [at, app] of this.#apps.entries()) this.#answers[at]?.push(question(app.limits));
  }

  #drawQuestion(isAlone: boolean): (limits: PlainLimits) => Promise<unknown> {
    const random = this.#random;
    const calls = this.#drawCaller();
    const mails = this.#drawCaller();
    const who = random.pick<Who>(
      { calls },
      { calls },
      { mails },
      { calls, mails },
      { mails, calls },
    );
    const milliseconds = random.pick(1, 500, 5000);
    // Of several answers in one turn one is watched, and which one is the first of them is up to the way they took.
    const seen =
      isAlone && random.chance(0.2) ? withoutLooking : (answer: Answer) => ({ ...answer });
    switch (random.int(0, 12)) {
      case 0:
        return (limits) => limits.take(who, { signal: new AbortController().signal }).then(seen);
      case 1:
        return (limits) => limits.hold({ ...who, open: calls }).then(endAtOnce);
      case 2:
        return (limits) => limits.run(who, () => "done").then(seen);
      case 3:
        return (limits) => limits.pause({ calls }, { milliseconds });
      case 4:
        return random.chance(0.4) ? (limits) => limits.reset(who) : (limits) => limits.inspect(who);
      default:
        return (limits) => limits.take(who).then(seen);
    }
  }

  #drawCaller(): unknown {
    const random = this.#random;
    if (random.chance(0.85)) return random.pick("ada", "ada", "bob", "cy", "dee");
    const odd = ["", "user:undefined", "#ada", "calls", "nameless", "everyone", LONG, 7, "7"];
    return random.pick<unknown>(skip, everyone, { id: everyone }, { id: "ada" }, ...odd);
  }
}

/** Whoever of two that ask at the same moment is told of first has never followed any order. */
function byMoment<Told extends Moment>(told: readonly Told[]): readonly Told[] {
  const sorted = told.map((one) => ({ one, text: JSON.stringify(one) }));
  sorted.sort((a, b) => a.one.at - b.one.at || a.text.localeCompare(b.text));
  return sorted.map(({ one }) => one);
}

/** Everything but what tells the library that somebody has looked. */
function withoutLooking({ limits }: Answer): unknown {
  return limits;
}

async function endAtOnce(held: Awaited<ReturnType<PlainLimits["hold"]>>): Promise<unknown> {
  await held.end?.();
  return { ok: held.ok, limits: held.limits };
}

it.each(Array.from({ length: 10 }, (_, i) => i * 1000))(
  "nobody can tell which way a request took, whatever comes before and after it: seeds from %i",
  async (first) => {
    for (let i = 0; i < APPS_IN_ONE_TEST; i++)
      await new BothWays(first + i).run().catch((error: unknown) => {
        throw new Error(`with seed ${first + i}`, { cause: error });
      });
  },
);

it.each(
  Object.values(Written).flatMap((written) => [
    [written, true] as const,
    [written, false] as const,
  ]),
)(
  "whoever is over a pause comes in one after the other, %s, observed: %s",
  async (written, isObserved) => {
    const { limits } = openApp(written, { isObserved });
    await limits.pause({ calls: "ada" }, { milliseconds: 500 });
    await pass(501);
    // A look at what is used alone would let all of them in.
    const isIn = async () => (await limits.take({ calls: "ada" })).ok;
    expect([await isIn(), await isIn()]).toEqual([true, false]);
    await pass(600);
    expect([await isIn(), await isIn()]).toEqual([true, false]);
  },
);

it.each([
  ["a little, and it goes on with its counts", 120, 10],
  ["a lot, and it begins anew", 300, 240],
])("a limit whose number has changed %s, on both ways", async (_, size, left) => {
  for (const [burst, isObserved] of [
    [undefined, true],
    [undefined, false],
    [Burst.WHOLE_LIMIT, true],
    [Burst.WHOLE_LIMIT, false],
  ] as const) {
    const answers = Object.values(Written).map(async (written) => {
      const store = memory();
      const before = openApp(written, { store, isObserved, calls: { ...HUNDRED, burst } });
      for (let i = 0; i < 50; i++) void (await before.limits.take({ calls: "ada" })).ok;
      await before.limits.close({ within: { seconds: 0 } });
      const { limits } = openApp(written, {
        store,
        isObserved,
        calls: { ...HUNDRED, size, burst },
      });
      // Beyond what the number before allowed.
      for (let i = 0; i < 59; i++) void (await limits.take({ calls: "ada" })).ok;
      return [await limits.take({ calls: "ada" }), await limits.inspect({ calls: "ada" })];
    });
    const [numbers, functions] = await Promise.all(answers);
    expect(numbers).toMatchObject([{ limits: { calls: { left } } }, { calls: { left } }]);
    expect(numbers).toEqual(functions);
  }
});

it.each(Object.values(Written))(
  "whoever has used least is forgotten first, also where the number of the limit has changed, %s",
  async (written) => {
    const options = { store: memory({ maxCallers: 2 }), isObserved: false };
    const before = openApp(written, options).limits;
    const takeTimes = async (limits: PlainLimits, calls: string, times: number) => {
      for (let i = 0; i < times; i++) void (await limits.take({ calls })).ok;
    };
    await takeTimes(before, "ada", 10);
    await before.close({ within: { seconds: 0 } });
    // A unit is used for half a second now, and before it was a little longer.
    const { limits } = openApp(written, { ...options, calls: { ...HUNDRED, size: 120 } });
    await takeTimes(limits, "ada", 10);
    await takeTimes(limits, "bob", 22);
    // A newcomer has used least of all, until what the others have used is nearly over: ada's now, and bob's a second later.
    await pass(10_700);
    await takeTimes(limits, "cy", 1);
    expect(await limits.inspect({ calls: "bob" })).toMatchObject({ calls: { left: 98 } });
  },
);

it.each(Object.values(Written))(
  "whoever is told that one is left gets in, however a pace divides its time, %s",
  async (written) => {
    for (const size of [28, 35]) {
      const { limits } = openApp(written, { calls: { size, periodMs: SECOND, burst: 5 } });
      for (let i = 0; i < 400; i++) {
        const { calls } = await limits.inspect({ calls: "ada" });
        const { ok } = await limits.take({ calls: "ada" });
        expect(ok).toBe(calls?.left !== 0);
        if (!ok) await pass(1);
      }
    }
  },
);

it.each(Object.values(Written))(
  "a limiter goes on with its counts when another of its name was refused at its store, %s",
  async (written) => {
    const store = memory();
    const { limits } = openApp(written, { store, calls: { ...HUNDRED, size: 2 } });
    expect((await limits.take({ calls: "ada" })).ok).toBe(true);
    expect(() => openApp(written, { store })).toThrow("would use the same counts");
    expect((await limits.take({ calls: "ada" })).ok).toBe(true);
    expect((await limits.take({ calls: "ada" })).ok).toBe(false);
  },
);

describe.each(Object.values(Written))("within one turn, %s", (written) => {
  const open = (size: number) => openApp(written, { calls: { size, periodMs: MINUTE } }).limits;
  const name = "ada";
  const who = { calls: name };

  it("requests of every kind count in the order in which they came", async () => {
    const limits = open(3);
    const answers = await Promise.all([
      limits.run({ ...who, open: name }, () => 1),
      limits.take(who),
      limits.take(who, { signal: new AbortController().signal }),
      limits.take(who),
      limits.hold(who),
    ]);
    expect(answers.map(({ ok }) => ok)).toEqual([true, true, true, false, false]);
  });

  it("a pause holds for whoever asks after it, at each of its limits, and for nobody before", async () => {
    const limits = open(3);
    const before = limits.take(who);
    void limits.pause({ mails: name, calls: name }, { milliseconds: 5000 });
    const after = limits.take(who);
    expect([(await before).ok, (await after).ok]).toEqual([true, false]);
  });

  it("a reset forgets who asked before it, and nobody after", async () => {
    const limits = open(1);
    const before = limits.inspect(who);
    const asked = [limits.take(who), limits.take(who), limits.reset(who), limits.take(who)];
    const after = limits.inspect(who);
    expect(await Promise.all(asked)).toMatchObject([
      { ok: true },
      { ok: false },
      true,
      { ok: true },
    ]);
    expect([await before, await after]).toMatchObject([
      { calls: { left: 1 } },
      { calls: { left: 0 } },
    ]);
  });

  it("a place is free for whoever asks after its end", async () => {
    const limits = open(9);
    const held = [await limits.hold({ open: name }), await limits.hold({ open: name })];
    void held[0]?.end?.();
    expect((await limits.hold({ open: name, ...who })).ok).toBe(true);
  });
});

const PLACES = ["size", "override", "log", "decision", "ended", "failed"] as const;
const INNER = ["take", "run", "pause", "reset", "close"] as const;
type Inner = (typeof INNER)[number];

const AT_BOTH: Who = { calls: "ada", mails: "ada" };

/** A request at simple limits and more. In the middle of it a function of the app asks again for the same caller. */
async function askInTheMiddle(
  written: Written,
  place: Place,
  inner: Inner,
  { who = AT_BOTH, isObserved = true } = {},
) {
  let isReady = false;
  let innerAnswer: unknown;
  const whenCalled = (where: Place) => {
    if (!isReady || where !== place) return;
    isReady = false;
    innerAnswer = {
      take: () => limits.take(who).then(({ ok }) => ok),
      run: () => limits.run({ ...who, open: "ada" }, () => 1).then(({ ok }) => ok),
      pause: () => limits.pause(who, { milliseconds: 5000 }),
      reset: () => limits.reset(who),
      close: () => limits.close({ within: { seconds: 0 } }),
    }[inner]();
  };
  const { limits } = openApp(written, { maxCallers: 1, isObserved, whenCalled });
  const failed = () => {
    whenCalled("failed");
    return false;
  };
  // The next caller pushes this one out, and the log hears of it.
  void (await limits.take({ calls: "bob", mails: "bob" })).ok;
  isReady = true;
  const outer = await {
    size: () => limits.take({ ...who, sized: "ada" }),
    override: () => limits.take(who),
    log: () => limits.take(who),
    decision: () => limits.take(who),
    ended: () => limits.run({ ...who, open: "ada" }, () => 1),
    failed: () => limits.run({ ...who, attempts: "ada" }, () => 1, { failed }),
  }[place]();
  const { calls, mails } = await limits.inspect(who);
  return {
    outer: outer.ok ? "let in" : outer.reason,
    inner: await innerAnswer,
    left: [calls?.left, mails?.left],
  };
}

describe("a function of the app that asks again in the middle of a request", () => {
  const isBefore = (place: Place) => place === "size" || place === "override";
  const expected = {
    before: {
      take: { outer: "let in", inner: true, left: [98, 98] },
      run: { outer: "let in", inner: true, left: [98, 98] },
      pause: { outer: "OVER_LIMIT", inner: undefined, left: [0, 0] },
      reset: { outer: "let in", inner: false, left: [99, 99] },
      close: { outer: "CLOSING", inner: undefined, left: [100, 100] },
    },
    after: {
      take: { outer: "let in", inner: true, left: [98, 98] },
      run: { outer: "let in", inner: true, left: [98, 98] },
      pause: { outer: "let in", inner: undefined, left: [0, 0] },
      reset: { outer: "let in", inner: true, left: [100, 100] },
      close: { outer: "let in", inner: undefined, left: [99, 99] },
    },
  };

  it.each(PLACES.flatMap((place) => INNER.map((inner) => [place, inner] as const)))(
    "finds all of it counted or nothing, and changes nothing twice: %s, which asks to %s",
    async (place, inner) => {
      const answer = expected[isBefore(place) ? "before" : "after"][inner];
      for (const written of Object.values(Written))
        expect(await askInTheMiddle(written, place, inner)).toEqual(answer);
    },
  );

  it.each(INNER)("does so at one limit alone too, where `override` asks to %s", async (inner) => {
    const { left, ...rest } = expected.before[inner];
    const alone = { who: { calls: "ada" }, isObserved: false };
    for (const written of Object.values(Written))
      expect(await askInTheMiddle(written, "override", inner, alone)).toEqual({
        ...rest,
        left: [left[0], undefined],
      });
  });

  it.each(Object.values(Written))(
    "finds a pause there when the log hears of it, %s",
    async (written) => {
      let answer: Promise<Answer> | undefined;
      const { limits } = openApp(written, {
        whenCalled: (place) => {
          if (place === "log") answer ??= limits.take({ calls: "ada" });
        },
      });
      await limits.pause({ calls: "ada" }, { milliseconds: 5000 });
      expect((await answer)?.ok).toBe(false);
    },
  );

  it.each(Object.values(Written))(
    "finds a place free when an observer hears of its end, %s",
    async (written) => {
      let answer: Promise<Answer> | undefined;
      const { limits } = openApp(written, {
        whenCalled: (place) => {
          if (place === "ended") answer ??= limits.hold({ calls: "ada", open: "ada" });
        },
      });
      const held = [await limits.hold({ open: "ada" }), await limits.hold({ open: "ada" })];
      await held[0]?.end?.();
      expect((await answer)?.ok).toBe(true);
    },
  );
});
