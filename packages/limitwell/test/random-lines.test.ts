import { expect, it } from "vitest";
import {
  Burst,
  concurrency,
  defineLimits,
  type LimitActivity,
  memory,
  OverLimit,
  rate,
  skip,
} from "../src/index.ts";
import { BreakableStore } from "./breakable-store.ts";
import { follow, moveTimeByHand, pass } from "./moved-time.ts";
import { type Random, randomFrom } from "./random-from.ts";

moveTimeByHand();

/** More of them, for a longer look: `LINES=100 pnpm exec vitest run random-lines --testTimeout=60000`. */
const LINES_IN_ONE_TEST = Number(process.env["LINES"] ?? 4);
/** How late somebody in front may be who has room: a few answers of the store, and a timer. */
const LATE_MS = 40;
/** Two sizes of each line, near enough to each other that a change keeps what was counted. */
const SIZES: readonly (readonly [number, number])[] = [
  [1, 1],
  [2, 3],
  [5, 7],
  [20, 30],
  [100, 120],
  [130, 200],
  [400, 500],
];

interface Request {
  readonly arrivedAt: number;
  /** The size of the limit when it came, which holds for it. */
  readonly size: number;
  readonly cost: number;
  /** The least that it has counted since. */
  least: number;
  letInAt?: number;
  isAnswered: boolean;
  hasLeft: boolean;
}

/** Plays requests that come, wait, leave, cost another amount and end, and tells what went wrong. */
class RandomLine {
  readonly faults: string[] = [];
  readonly requests: Request[] = [];
  readonly #seed: number;
  readonly #random: Random;
  readonly #sizes: readonly [number, number];
  readonly #periodMs: number;
  readonly #upToMs: number;
  readonly #isPace: boolean;
  readonly #hasOpenWork: boolean;
  readonly #limits;
  #size: number;
  #readActivity: () => readonly LimitActivity[] = () => [];
  readonly #resetAt: number[] = [];
  #front: Request | undefined;
  #hasRoomSince: number | undefined;
  #isLooking = false;

  constructor(seed: number) {
    const random = randomFrom(seed);
    this.#seed = seed;
    this.#random = random;
    this.#sizes = random.pick(...SIZES);
    this.#size = this.#sizes[0];
    this.#periodMs = random.pick(300, 700, 1500);
    this.#upToMs = random.pick(200, 600, 2000);
    this.#isPace = random.chance(0.3);
    this.#hasOpenWork = random.chance(0.4);
    const store = random.chance(0.5) ? new BreakableStore() : memory();
    if (store instanceof BreakableStore) store.answersAfterMs = random.int(0, 5);
    const wait = { waitUpTo: { milliseconds: this.#upToMs }, maxWaiting: { perCaller: 1000 } };
    const waits = { overLimit: wait };
    this.#limits = defineLimits(
      {
        calls: rate(
          () => this.#size,
          { milliseconds: this.#periodMs },
          {
            fallback: 1,
            counts: "units",
            ...waits,
            ...(this.#isPace ? { burst: Burst.WHOLE_LIMIT } : {}),
          },
        ),
        open: concurrency(3, waits),
        watched: rate(1, { minutes: 1 }, { overLimit: OverLimit.LOG_ONLY }),
      },
      {
        store,
        observe: [
          {
            start: (_, now) => {
              this.#readActivity = now;
            },
          },
        ],
        log: () => undefined,
      },
    );
  }

  async run(): Promise<void> {
    const random = this.#random;
    for (let step = 0; step < 400 && this.faults.length < 3; step++) {
      if (random.chance(0.02)) this.#size = random.pick(...this.#sizes);
      if (random.chance(0.6)) void this.#ask();
      if (random.chance(0.03))
        void this.#limits.pause({ calls: "ada" }, { milliseconds: random.int(1, this.#periodMs) });
      if (random.chance(0.01)) void this.#reset();
      if (!this.#isLooking) void this.#lookAtFront();
      const oneUnit = Math.ceil(this.#periodMs / this.#size);
      await pass(random.pick(0, 1, random.int(1, 20), oneUnit));
    }
    await pass(this.#upToMs + this.#periodMs * 3 + 200);
    await this.#lookAtTheEnd();
    this.#lookAtPeriods();
  }

  #tell(what: string): void {
    this.faults.push(`seed ${this.#seed}, at ${performance.now().toFixed(0)}: ${what}`);
  }

  async #ask(): Promise<void> {
    const random = this.#random;
    const cost = random.chance(0.5) ? 1 : random.int(1, this.#sizes[0]);
    const leaves = new AbortController();
    if (random.chance(0.1)) setTimeout(() => leaves.abort(), random.int(0, this.#upToMs));
    const request: Request = {
      arrivedAt: performance.now(),
      size: this.#size,
      cost,
      least: cost,
      isAnswered: false,
      hasLeft: false,
    };
    leaves.signal.addEventListener("abort", () => {
      request.hasLeft = true;
    });
    this.requests.push(request);
    const who = {
      calls: "ada",
      open: this.#hasOpenWork && random.chance(0.5) ? "ada" : skip,
      watched: random.chance(0.5) ? "ada" : skip,
    };
    const held = await this.#limits.hold(who, { cost: { units: cost }, signal: leaves.signal });
    request.isAnswered = true;
    if (performance.now() - request.arrivedAt > this.#upToMs + 20)
      this.#tell("somebody waited longer than it may");
    if (!held.ok) return;
    request.letInAt = performance.now();
    const correct = () => {
      const real = random.int(0, cost);
      request.least = Math.min(request.least, real);
      held.setCost({ units: real });
    };
    if (random.chance(0.2)) correct();
    await new Promise((resolve) => setTimeout(resolve, random.int(0, 60)));
    if (random.chance(0.2)) correct();
    await held.end();
    if (random.chance(0.1)) correct();
  }

  async #reset(): Promise<void> {
    this.#resetAt.push(performance.now());
    await this.#limits.reset({ calls: "ada" });
    this.#resetAt.push(performance.now());
  }

  /** Is there room for the one in front, and since when? */
  async #lookAtFront(): Promise<void> {
    this.#isLooking = true;
    const front = this.requests.find(({ isAnswered, hasLeft }) => !isAnswered && !hasLeft);
    const { size, left } = (await this.#limits.inspect({ calls: "ada" })).calls ?? {
      size: 0,
      left: 0,
    };
    const leftForFront = front === undefined || left === 0 ? 0 : left + front.size - size;
    if (front === undefined || front !== this.#front || leftForFront < front.cost)
      this.#hasRoomSince = undefined;
    else this.#hasRoomSince ??= performance.now();
    this.#front = front;
    this.#isLooking = false;
    // With open work it may stand at the other limit.
    if (this.#hasOpenWork || this.#hasRoomSince === undefined) return;
    if (performance.now() - this.#hasRoomSince <= LATE_MS) return;
    this.#tell(`${front?.cost} of ${front?.size} stand still beside ${leftForFront} free`);
    this.#hasRoomSince = undefined;
  }

  async #lookAtTheEnd(): Promise<void> {
    if (this.requests.some(({ isAnswered }) => !isAnswered)) this.#tell("somebody got no answer");
    for (const { limit, open, waiting } of this.#readActivity())
      if (open + waiting > 0) this.#tell(`${limit} keeps ${open} open and ${waiting} waiting`);
    const places = follow(this.#limits.inspect({ open: "ada" }));
    await pass(10);
    if (places.answer?.open?.left !== 3) this.#tell("a place was left behind");
  }

  /** From each request on, no more than the limit may pass within one period. */
  #lookAtPeriods(): void {
    const passed = this.requests.filter(({ letInAt }) => letInAt !== undefined);
    const largest = Math.max(...this.#sizes);
    // At a pace, up to twice as much fits into one period.
    const most = this.#isPace ? largest * 2 : largest;
    for (const { letInAt: from = 0 } of passed) {
      const until = from + this.#periodMs - 10;
      if (this.#resetAt.some((at) => at >= from && at < until)) continue;
      const total = passed
        .filter(({ letInAt = 0, arrivedAt }) => arrivedAt >= from && letInAt < until)
        .reduce((sum, { least }) => sum + least, 0);
      if (total > most) this.#tell(`${total} of ${largest} passed within one period`);
    }
  }
}

it.each(Array.from({ length: 10 }, (_, i) => i * 1000))(
  "whatever comes, a line never stands still, lets nobody in too much, and answers everybody: seeds from %i",
  async (first) => {
    const lines = Array.from({ length: LINES_IN_ONE_TEST }, (_, i) => new RandomLine(first + i));
    for (const line of lines) await line.run();
    expect(lines.flatMap(({ faults }) => faults).slice(0, 10)).toEqual([]);
    expect(lines.flatMap(({ requests }) => requests).length).toBeGreaterThan(LINES_IN_ONE_TEST);
  },
);
