import { expect, it } from "vitest";
import { concurrency, defineLimits, everyone, type Limits, rate } from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { moveTimeByHand, pass } from "./moved-time.ts";
import { type Random, randomFrom } from "./random-from.ts";

moveTimeByHand();

/** More of them, for a longer look: `APPS=100 pnpm exec vitest run random-shorter-waits --testTimeout=60000`. */
const APPS_IN_ONE_TEST = Number(process.env["APPS"] ?? 15);
const UP_TO_MS = [100, 250, 600, 1500, 4000] as const;
const USERS = ["ada", "bob", "cy"] as const;
/** So many units a request needs at most. */
const LARGEST = 6;

/** One limit of the app, and how somebody without the library would describe it. */
interface Rule {
  readonly name: string;
  readonly size: number;
  readonly upToMs: number;
  readonly isShared: boolean;
  /** Absent for open work. */
  readonly periodMs: number | undefined;
  /** Can a request need several units at once? */
  readonly hasUnits: boolean;
}

interface Request {
  readonly user: string;
  readonly rules: readonly Rule[];
  /** What it needs at each limit that counts units. */
  readonly units: number;
  readonly askedAt: number;
  letInAt?: number;
  endedAt?: number;
  refusedAt?: number;
  refusedBy?: string | undefined;
}

/**
 * Lets random requests, small and large, wait at several limits with times of their own. Works out from what happened who
 * had to be refused when, and whether somebody has passed another one.
 */
class RandomApp {
  readonly faults: string[] = [];
  readonly requests: Request[] = [];
  readonly #random: Random;
  readonly #rules: readonly Rule[];
  readonly #limits: Limits<Record<string, ReturnType<typeof concurrency>>>;
  readonly #seed: number;
  /** How long the store takes for the questions of one request. */
  readonly #lateMs: number;

  constructor(seed: number) {
    const random = randomFrom(seed);
    this.#seed = seed;
    this.#random = random;
    const hasRates = random.chance(0.4);
    const hasLarge = random.chance(0.5);
    this.#rules = Array.from({ length: random.int(2, 4) }, (_, at) => {
      const periodMs = hasRates && random.chance(0.4) ? random.pick(200, 1000) : undefined;
      const hasUnits = hasLarge && periodMs === undefined && random.chance(0.6);
      return {
        name: `limit-${at}`,
        size: hasUnits ? LARGEST + random.int(0, 4) : random.int(1, 3),
        upToMs: random.pick(...UP_TO_MS),
        isShared: random.chance(0.6),
        periodMs,
        hasUnits,
      };
    });
    const store = random.chance(0.5) ? new BreakableStore() : undefined;
    if (store !== undefined && random.chance(0.5)) store.answersAfterMs = random.int(1, 3);
    if (store !== undefined && random.chance(0.3)) store.network = Network.NO_CONNECTION;
    this.#lateMs = store === undefined ? 1 : 10;
    const written = this.#rules.map(({ name, size, upToMs, periodMs, hasUnits }) => {
      const wait = { waitUpTo: { milliseconds: upToMs }, maxWaiting: { perCaller: 1000 } };
      const options = { overLimit: wait, ...(hasUnits ? { counts: "units" } : {}) };
      const limit =
        periodMs === undefined
          ? concurrency(size, options)
          : rate(size, { milliseconds: periodMs }, options);
      return [name, limit];
    });
    this.#limits = defineLimits(Object.fromEntries(written), {
      log: () => undefined,
      ...(store === undefined ? {} : { store }),
    });
  }

  async run(): Promise<void> {
    const random = this.#random;
    for (let step = 0; step < 150; step++) {
      this.#ask();
      await pass(random.pick(0, random.int(1, 30), random.int(1, 200)));
    }
    await pass(12_000);
    for (const request of this.requests) this.#judge(request);
  }

  #ask(): void {
    const random = this.#random;
    const user = random.pick(...USERS);
    const some = this.#rules.filter(() => random.chance(0.7));
    const rules = some.length > 0 ? some : this.#rules;
    const units = random.chance(0.3) ? random.int(2, LARGEST) : 1;
    const request: Request = { user, rules, units, askedAt: performance.now() };
    this.requests.push(request);
    const who = Object.fromEntries(
      rules.map(({ name, isShared }) => [name, isShared ? everyone : user]),
    );
    const workMs = random.pick(10, 60, 200, 700);
    const work = async () => {
      request.letInAt = performance.now();
      await new Promise((done) => setTimeout(done, workMs));
      request.endedAt = performance.now();
    };
    const cost = rules.some(({ hasUnits }) => hasUnits) ? { cost: { units } } : {};
    void this.#limits
      .run(who as never, work, cost as never)
      .then((answer: { ok: boolean; limit?: string }) => {
        if (answer.ok) return;
        request.refusedAt = performance.now();
        request.refusedBy = answer.limit;
      });
  }

  /** Those that count at this limit for the same caller. */
  #others(request: Request, rule: Rule): readonly Request[] {
    return this.requests.filter(
      (one) =>
        one !== request && one.rules.includes(rule) && (rule.isShared || one.user === request.user),
    );
  }

  /**
   * Was there no room for it at this limit, at any moment around this time? When one leaves and the next gets in within
   * the same millisecond, there was room between them.
   */
  #wasFull(request: Request, rule: Rule, at: number): boolean {
    const others = this.#others(request, rule);
    for (let near = at - this.#lateMs; near <= at + this.#lateMs; near++) {
      const taken = others.filter(({ letInAt = Infinity, endedAt = Infinity }) =>
        rule.periodMs === undefined
          ? letInAt < near && near < endedAt
          : letInAt < near && near < letInAt + rule.periodMs,
      );
      if (hasRoom(request, rule, taken)) return false;
    }
    return true;
  }

  /** Was it full at some moment around this time, or did somebody wait there who came before? */
  #mayHaveBeenFull(request: Request, rule: Rule, at: number): boolean {
    const others = this.#others(request, rule);
    const isWaiting = ({ askedAt, letInAt, refusedAt }: Request) =>
      askedAt <= request.askedAt && (letInAt ?? refusedAt ?? Infinity) >= at - this.#lateMs;
    if (others.some(isWaiting)) return true;
    const near = (from: number, to: number) => from <= at + this.#lateMs && to >= at - this.#lateMs;
    const taken = others.filter(({ letInAt = Infinity, endedAt = Infinity }) =>
      near(letInAt, rule.periodMs === undefined ? endedAt : letInAt + rule.periodMs),
    );
    return !hasRoom(request, rule, taken);
  }

  #judge(request: Request): void {
    const { askedAt, rules, letInAt, refusedAt, refusedBy } = request;
    const answeredAt = letInAt ?? refusedAt;
    if (answeredAt === undefined) {
      this.#tell(request, "has no answer");
      return;
    }
    if (letInAt !== undefined) this.#lookForPassed(request, letInAt);
    const waitedMs = answeredAt - askedAt;
    // Whoever waits longer than one of its limits allows had room there at that moment.
    for (const rule of rules) {
      const end = askedAt + rule.upToMs;
      if (end + this.#lateMs < answeredAt && this.#wasFull(request, rule, end))
        this.#tell(request, `waits longer than ${rule.name} allows, which was full`);
    }
    if (refusedAt === undefined) return;
    const by = rules.find(({ name }) => name === refusedBy);
    if (by === undefined) {
      this.#tell(request, "was refused by none of its limits");
      return;
    }
    if (!this.#mayHaveBeenFull(request, by, refusedAt))
      this.#tell(request, `was refused by ${by.name}, which had room`);
    // Before that time only a rate refuses, which knows that its room comes too late.
    const isEarly = waitedMs < by.upToMs - this.#lateMs;
    if (isEarly && !this.#comesTooLate(request, by, refusedAt))
      this.#tell(request, `was refused by ${by.name} before its time was over`);
  }

  /** Whoever waits for one limit alone has its place there, whatever it needs. */
  #lookForPassed(request: Request, letInAt: number): void {
    for (const rule of request.rules)
      for (const other of this.#others(request, rule)) {
        const isEarlier = other.askedAt + this.#lateMs < request.askedAt;
        const answeredAt = other.letInAt ?? other.refusedAt ?? Infinity;
        if (isEarlier && other.rules.length === 1 && letInAt + this.#lateMs < answeredAt)
          this.#tell(request, `has passed ${other.units} units of ${other.user} at ${rule.name}`);
      }
  }

  /** Would the next room of this rate come only after its own time? */
  #comesTooLate(request: Request, rule: Rule, at: number): boolean {
    const { periodMs, size } = rule;
    if (periodMs === undefined) return false;
    const others = this.#others(request, rule);
    const entries = others.flatMap(({ letInAt }) =>
      letInAt !== undefined && letInAt <= at + this.#lateMs ? [letInAt] : [],
    );
    const ahead = others.filter(
      ({ askedAt, letInAt, refusedAt }) =>
        askedAt <= request.askedAt && (letInAt ?? refusedAt ?? Infinity) >= at,
    ).length;
    let turn = at;
    for (let next = 0; next <= ahead; next++) {
      turn = Math.max(turn, (entries.toSorted((a, b) => a - b).at(-size) ?? -Infinity) + periodMs);
      entries.push(turn);
    }
    return turn + this.#lateMs > request.askedAt + rule.upToMs;
  }

  #tell({ user, askedAt, letInAt, refusedAt }: Request, what: string): void {
    const how = letInAt === undefined ? `refused at ${refusedAt}` : `let in at ${letInAt}`;
    this.faults.push(`seed ${this.#seed}: ${user}, asked at ${askedAt} and ${how}, ${what}`);
  }
}

function hasRoom({ units }: Request, { size, hasUnits }: Rule, taken: readonly Request[]): boolean {
  if (!hasUnits) return taken.length < size;
  return taken.reduce((sum, one) => sum + one.units, units) <= size;
}

it.each([0, 1000, 2000, 3000])(
  "keeps nobody for a limit that is full when its time is over, refuses nobody earlier, and keeps the order, from seed %i",
  async (from) => {
    const faults: string[] = [];
    let refused = 0;
    let letInAfterShorter = 0;
    for (let seed = from; seed < from + APPS_IN_ONE_TEST; seed++) {
      const app = new RandomApp(seed);
      await app.run();
      faults.push(...app.faults);
      refused += app.requests.filter(({ refusedAt }) => refusedAt !== undefined).length;
      letInAfterShorter += app.requests.filter(
        ({ askedAt, letInAt = 0, rules }) =>
          letInAt - askedAt > Math.min(...rules.map(({ upToMs }) => upToMs)),
      ).length;
    }
    expect(faults).toEqual([]);
    expect(refused).toBeGreaterThan(APPS_IN_ONE_TEST);
    expect(letInAfterShorter).toBeGreaterThan(APPS_IN_ONE_TEST);
  },
);
