import { hasPlaces, LimitKind } from "../../limits/limit.js";
import { monotonicMs } from "../../platform/clock.js";
import { memory } from "../memory/memory.js";
import { NEVER, type StoreLimit, type StoreLimitAnswer } from "../store.js";
import { expectSame, expectTrue } from "./expect.js";
import {
  exactFailures,
  exactRate,
  failuresAtPace,
  longQuota,
  millisecondsPerUnit,
  openWork,
  rateAtPace,
} from "./limits.js";
import { createRandom, type Random } from "./random.js";
import { type Checked, StoreProcess } from "./store-process.js";
import { defineStoreTest, Need } from "./store-test.js";
import { HOUR_MS, TestClock } from "./time.js";

const SEQUENCES = 80;
const STEPS = 500;
const PERIOD_MS = 10 * HOUR_MS;
const PAUSE_MS = 60_000;
const BLOCK = { firstMs: 2 * PERIOD_MS, mostMs: 8 * PERIOD_MS };
/** So many calls are listed when an answer differs. */
const CALLS_SHOWN = 12;

/** The same call in both stores: the one that is tested stands first. */
type Both<Value> = readonly [tested: Value, reference: Value];

export const comparisonTests = [
  defineStoreTest({
    name: `${SEQUENCES} random sequences of calls are answered as the memory store answers them`,
    needs: [Need.CAN_FAIL],
    test: async ({ processes: [one, two] }) => {
      const reference = memory();
      const clock = new TestClock();
      const others = [
        new StoreProcess(reference, "k", clock),
        new StoreProcess(reference, "k", clock),
      ] as const;
      const pairs: Both<StoreProcess>[] = [
        [one, others[0]],
        [two, others[1]],
      ];
      const seeds = Array.from({ length: SEQUENCES }, (_, i) => i + 1);
      await Promise.all(seeds.map((seed) => new Comparison(pairs, seed).run()));
    },
  }),
];

const Corrections = { ONLY_UP: "ONLY_UP", NONE: "NONE" } as const;
type Corrections = (typeof Corrections)[keyof typeof Corrections];

interface HeldWork {
  readonly process: Both<StoreProcess>;
  readonly checked: Both<Checked>;
  /**
   * How it may still be corrected, by the key of a limit, and else in every way. Stores tell in the same way how much of a
   * charge has drained only while its size stays, and where it counts only until a reset.
   */
  readonly corrections: Map<string, Corrections>;
}

/** One call, for the message when an answer differs. */
interface Call {
  readonly what: string;
  readonly keys: readonly string[];
}

/** One sequence. Its periods are hours long, so the moments that pass between two calls change no answer. */
class Comparison {
  readonly #processes: readonly Both<StoreProcess>[];
  readonly #seed: number;
  readonly #random: Random;
  readonly #open: HeldWork[] = [];
  readonly #ended: HeldWork[] = [];
  readonly #calls: Call[] = [];
  /** The limits whose answers are being compared, by their keys. */
  #compared: readonly string[] = [];
  /** The pace of the last charge or pause, by the key of its limit. */
  readonly #paces = new Map<string, number>();
  /** How long the same call took in both at most. So much can they be apart in time. */
  #longestMs = 1;

  constructor(processes: readonly Both<StoreProcess>[], seed: number) {
    this.#processes = processes;
    this.#seed = seed;
    this.#random = createRandom(seed);
  }

  async run(): Promise<void> {
    for (let step = 1; step <= STEPS; step++) {
      const which = `step ${step}`;
      try {
        await this.#step(which);
      } catch (error) {
        const said = error instanceof Error ? error.message : String(error);
        throw new Error(`Sequence ${this.#seed}, ${said}\n${this.#listLastCalls()}`);
      }
    }
  }

  /** All that led to the last answer. */
  #listLastCalls(): string {
    const compared = new Set(this.#compared);
    const calls = this.#calls.filter(({ keys }) => keys.some((key) => compared.has(key)));
    const last = calls.slice(-CALLS_SHOWN).map(({ what }) => `  ${what}`);
    return `The last ${last.length} of ${calls.length} calls there:\n${last.join("\n")}`;
  }

  #note(what: string, limits: readonly StoreLimit[]): string {
    this.#compared = limits.map(({ key }) => key);
    this.#calls.push({ what, keys: this.#compared });
    return what;
  }

  async #step(which: string): Promise<void> {
    const draw = this.#random(20);
    if (draw < 11) await this.#check(which);
    else if (draw < 14) await this.#finish(which, this.#open);
    else if (draw < 16) await this.#finish(which, this.#ended);
    else if (draw === 16) await this.#pause(which);
    else if (draw === 17) await this.#renew(which);
    else if (draw === 18 && this.#random(4) === 0) await this.#reset(which);
    else {
      const limits = this.#drawLimits();
      await this.#compareLooks(this.#note(`${which}, a look`, limits), limits);
    }
  }

  async #check(which: string): Promise<void> {
    const process = this.#drawProcess();
    const limits = this.#drawLimits();
    const what = this.#note(`${which}, a check of ${limits.map(describe).join(" and ")}`, limits);
    const checked = await this.#both((side) => process[side].check(limits));
    expectSame(checked[0].admitted, checked[1].admitted, `${what}: \`admitted\``);
    this.#compare(what, limits, [checked[0].limits, checked[1].limits]);
    if (!checked[0].admitted) return;
    for (const { limit } of checked[0].charged) this.#notePace(limit);
    this.#open.push({ process, checked, corrections: new Map() });
  }

  #notePace({ key, microsecondsPerUnit }: StoreLimit): void {
    if ((this.#paces.get(key) ?? microsecondsPerUnit) !== microsecondsPerUnit)
      this.#allowOnly(Corrections.ONLY_UP, key);
    this.#paces.set(key, microsecondsPerUnit);
  }

  #allowOnly(allowed: Corrections, key: string): void {
    for (const { corrections } of [...this.#open, ...this.#ended])
      if (corrections.get(key) !== Corrections.NONE) corrections.set(key, allowed);
  }

  /** Ends work that is open, or corrects once more what it cost. */
  async #finish(which: string, from: HeldWork[]): Promise<void> {
    if (from.length === 0) return;
    const [work] = from.splice(this.#random(from.length), 1) as [HeldWork];
    const { asked } = work.checked[0];
    const costs = asked.map((limit, at) => {
      const isOneAtMost = limit.kind === LimitKind.FAILURES || limit.block !== undefined;
      const cost = isOneAtMost
        ? this.#random(limit.units + 1)
        : this.#random(this.#random(8) === 0 ? 40 : 6);
      // An attempt that ends is no correction yet.
      if (limit.kind === LimitKind.FAILURES && from === this.#open) return cost;
      const allowed = work.corrections.get(limit.key);
      if (allowed === undefined) return cost;
      const counted = this.#countedAt(work, at);
      return allowed === Corrections.NONE ? counted : Math.max(cost, counted);
    });
    const what = this.#note(
      `${which}, an end of ${asked.map(describe).join(" and ")} at a cost of ${costs.join(" and ")}`,
      asked,
    );
    await this.#both((side) => work.process[side].finish(work.checked[side], ...costs));
    this.#ended.push(work);
    await this.#compareLooks(what, asked);
  }

  /** The units that work counts at one of its limits now, after earlier corrections. */
  #countedAt({ checked }: HeldWork, position: number): number {
    return checked[0].charged.find((charge) => charge.position === position)?.limit.units ?? 0;
  }

  async #pause(which: string): Promise<void> {
    const limit = this.#drawLimit();
    if (limit.kind !== LimitKind.RATE || limit.block !== undefined) return;
    const process = this.#drawProcess();
    const what = this.#note(`${which}, a pause of ${describe(limit)}`, [limit]);
    await this.#both((side) => process[side].pause(limit, PAUSE_MS));
    this.#notePace(limit);
    await this.#compareLooks(what, [limit]);
  }

  /** One place that may be there, and one that no store has seen. */
  async #renew(which: string): Promise<void> {
    const work = this.#open[this.#random(this.#open.length || 1)];
    const place = work?.checked[0].charged.find(({ limit }) => hasPlaces(limit.kind));
    const drawn = this.#drawLimit();
    const unknown = { ...drawn, units: Math.max(1, drawn.units) };
    if (work === undefined || place === undefined || !hasPlaces(unknown.kind)) return;
    const putBack = this.#random(2) === 0;
    const number = 1_000_000 + this.#ended.length + this.#open.length;
    const lost = work.checked.map((checked) => {
      const charged = [{ position: 0, limit: unknown, mark: "0" }];
      return { ...checked, number, asked: [unknown], charged };
    }) as unknown as Both<Checked>;
    const what = this.#note(
      `${which}, a renewal of ${describe(place.limit)} and of unknown ${describe(unknown)}${putBack ? ", which is put back" : ""}`,
      [place.limit, unknown],
    );
    const gone = await this.#both((side) => {
      const places = [
        { work: work.checked[side], limit: place.limit },
        { work: lost[side], putBack },
      ];
      return work.process[side].renew(places);
    });
    expectSame(gone[0], gone[1], `${what}: which places were gone`);
    await this.#compareLooks(what, [place.limit, unknown]);
    if (putBack) await this.#both((side) => work.process[side].finish(lost[side], 1));
  }

  async #reset(which: string): Promise<void> {
    const limits = this.#drawLimits();
    const process = this.#drawProcess();
    const what = this.#note(`${which}, a reset of ${limits.map(describe).join(" and ")}`, limits);
    const found = await this.#both((side) => process[side].reset(...limits));
    for (const { key } of limits) this.#allowOnly(Corrections.NONE, key);
    expectSame(found[0], found[1], `${what}: the answer`);
    await this.#compareLooks(what, limits);
  }

  async #compareLooks(what: string, asked: readonly StoreLimit[]): Promise<void> {
    // At a limit that blocks, each request takes 1 at most.
    const limits = asked.map((limit) => {
      return { ...limit, units: this.#random(limit.block === undefined ? 3 : 2) };
    });
    const process = this.#drawProcess();
    this.#compare(what, limits, await this.#both((side) => process[side].inspectAll(limits)));
  }

  #compare(
    what: string,
    limits: readonly StoreLimit[],
    answers: Both<readonly StoreLimitAnswer[]>,
  ): void {
    for (const [i, limit] of limits.entries()) {
      const [tested, reference] = answers.map((all) => all[i]) as unknown as Both<StoreLimitAnswer>;
      const which = `${what}, limit ${i + 1}`;
      this.#compared = [limit.key];
      expectSame(
        facts(limit, tested),
        facts(limit, reference),
        `${which}: \`room\`, \`charged\` and the kind of \`waitMs\``,
      );
      const apart = this.#timeApart(limit);
      if (!this.#isAtEdge(limit, reference, apart))
        expectSame(tested.left, reference.left, `${which}: \`left\``);
      const times = [
        ["fullAgainMs", tested.fullAgainMs, reference.fullAgainMs],
        ["waitMs", Number(tested.waitMs), Number(reference.waitMs)],
      ] as const;
      for (const [name, ours, theirs] of times) {
        const close = !(Math.abs(ours - theirs) > apart);
        expectTrue(close, `${which}: \`${name}\` is ${ours}, and the memory store says ${theirs}`);
      }
    }
  }

  /** The same charge may end one group later in one of the two stores. */
  #timeApart({ groupMs }: StoreLimit): number {
    return 50 + 4 * this.#longestMs + (groupMs > 1 ? groupMs : 0);
  }

  /** When a unit is about to be free in one store, it may be free already in the other. */
  #isAtEdge(limit: StoreLimit, { fullAgainMs }: StoreLimitAnswer, apart: number): boolean {
    const pace = millisecondsPerUnit(limit);
    if (pace === 0 || fullAgainMs === 0) return false;
    const sinceWhole = fullAgainMs % pace;
    return sinceWhole > 0 && sinceWhole < Math.min(apart, pace / 100);
  }

  async #both<Value>(call: (side: 0 | 1) => Promise<Value>): Promise<Both<Value>> {
    const began = monotonicMs();
    const answers = await Promise.all([call(0), call(1)]);
    this.#longestMs = Math.max(this.#longestMs, monotonicMs() - began);
    return answers;
  }

  #drawProcess(): Both<StoreProcess> {
    return this.#processes[this.#random(this.#processes.length)] as Both<StoreProcess>;
  }

  /** One to three limits, each with a count of its own. */
  #drawLimits(): StoreLimit[] {
    const drawn = Array.from({ length: 1 + this.#random(3) }, () => this.#drawLimit());
    return [...new Map(drawn.map((limit) => [limit.key, limit])).values()];
  }

  /** Limits that share a count are no more than twice as large as each other. */
  #drawLimit(): StoreLimit {
    const random = this.#random;
    const sizes = [[0], [1], [2, 3], [8, 10, 15]][random(4)] ?? [10];
    const size = sizes[random(sizes.length)] ?? 10;
    const caller = random(2);
    const units = random(5) === 0 ? random(12) : 1;
    const changes = (name: string) => {
      const key = `${this.#seed}-${name}-${sizes.join("-")}-${caller}`;
      return {
        key,
        name: `${name}-${caller}`,
        units,
        enforced: random(5) > 0,
        groupMs: caller === 0 ? 1 : 300_000,
      };
    };
    const periodMs = PERIOD_MS + random(2) * HOUR_MS;
    const blocks = (name: string) => {
      return { ...changes(`${name}-with-block`), units: 1, enforced: true, block: BLOCK };
    };
    switch (random(9)) {
      case 0:
        return exactRate(size, PERIOD_MS, changes("exact-rate"));
      case 1:
        return rateAtPace(size, periodMs, changes("rate-at-pace"));
      case 2:
        return exactFailures(size, PERIOD_MS, changes("exact-failures"));
      case 3:
        return failuresAtPace(size, periodMs, changes("failures-at-pace"));
      case 4:
        return longQuota(size, changes("quota"));
      case 5:
        return exactRate(Math.max(1, size), PERIOD_MS, blocks("exact-rate"));
      case 6:
        return exactFailures(Math.max(1, size), PERIOD_MS, blocks("exact-failures"));
      case 7:
        return failuresAtPace(Math.max(1, size), periodMs, blocks("failures-at-pace"));
      default:
        return openWork(size, changes("open-work"));
    }
  }
}

/** Without what a store may answer either way: `waitMs` where there is room, and `charged` where no place is held. */
function facts(
  { kind, units }: StoreLimit,
  { room, charged, waitMs }: StoreLimitAnswer,
): readonly unknown[] {
  const wait = waitMs === NEVER ? NEVER : typeof waitMs;
  return [room, (units > 0 || !hasPlaces(kind)) && charged, room ? "room" : wait];
}

function describe({ name, units, size }: StoreLimit): string {
  return `${name} (${units} of ${size})`;
}
