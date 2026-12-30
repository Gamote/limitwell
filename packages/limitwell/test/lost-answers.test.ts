import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memory } from "../src/index.ts";
import { type DefineStoreOptions, defineStore } from "../src/store.ts";
import type {
  Store,
  StoreAnswer,
  StoreCall,
  StoreCheck,
  StoreLimit,
  StoreLimitAnswer,
} from "../src/stores/store.ts";
import { everyKind } from "../src/stores/suite/limits.ts";
import { type Random, randomFrom } from "./random-from.ts";
import { Table } from "./table.ts";

/** More of them, for a longer look: `RUNS=5000 pnpm exec vitest run lost-answers --testTimeout=300000`. */
const RUNS = Number(process.env["RUNS"] ?? 60);
const STEPS = 60;
const MINUTE_MS = 60_000;
/** A call isn't sent again after more than two minutes. */
const LATEST_COPY_MS = 110_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: 1_800_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

/** What can happen to a call on its way to the database and back. */
const Fate = {
  ANSWERED: "ANSWERED",
  /** The client sends it again by itself, since its connection broke. */
  ARRIVES_TWICE: "ARRIVES_TWICE",
  LOST_BEFORE: "LOST_BEFORE",
  /** Saved, but nobody hears of it. A copy can arrive later. */
  LOST_AFTER: "LOST_AFTER",
  /** Saved, and the answer doesn't come in time. Later the client sends it again by itself. */
  SLOW: "SLOW",
} as const;
type Fate = (typeof Fate)[keyof typeof Fate];

type Change = DefineStoreOptions["change"];

/** One call that may arrive more than once, and what `memory()` says when it arrives once. */
interface Sent<Answer> {
  readonly what: string;
  readonly sentAt: number;
  readonly send: (call: StoreCall) => Promise<Answer>;
  readonly inMemory: () => Promise<Answer>;
  /** Of the time that counted. */
  first?: Answer;
  /** What somebody heard in the end, so nobody asks again. */
  heard?: Answer;
  isAnswered: boolean;
}

const call = { signal: new AbortController().signal };
const processes = ["one", "two"];

class World {
  readonly #random: Random;
  readonly #reference: Store = memory();
  readonly #stores: readonly Store[];
  readonly #limits: readonly StoreLimit[];
  readonly #late: { readonly sent: Sent<unknown>; readonly arrive: () => Promise<void> }[] = [];
  readonly #slow: (() => Promise<void>)[] = [];
  readonly #sent: Sent<unknown>[] = [];
  readonly #open: { readonly check: StoreCheck; readonly sent: Sent<StoreAnswer> }[] = [];
  readonly notes: string[] = [];
  #number = 0;
  #fate: Fate = Fate.ANSWERED;
  #underWay: Sent<unknown> | undefined;

  constructor(random: Random) {
    this.#random = random;
    const change = new Table().connect();
    this.#stores = processes.map(() =>
      defineStore({ name: "Table", change: this.#breakable(change) }),
    );
    this.#limits = everyKind(6, MINUTE_MS).map(({ limit }) => limit);
  }

  async run(): Promise<void> {
    for (let step = 0; step < STEPS; step++) {
      // A quota can't tell a charge from before a reset when both have the same millisecond.
      vi.setSystemTime(Date.now() + 1);
      await this.#step();
      await this.#compare();
    }
    while (this.#slow.length > 0) await this.#goOn();
    await this.#compare();
  }

  /** The way to the database, on which a call has the fate that was drawn for it. */
  #breakable(change: Change): Change {
    return async (...asked): Promise<unknown> => {
      const fate = this.#fate;
      const sent = this.#underWay as Sent<unknown>;
      if (sent === undefined) return change(...asked);
      const arrive = async () => {
        await change(...asked);
        await this.#count(sent);
      };
      if (fate === Fate.LOST_BEFORE) {
        this.#late.push({ sent, arrive });
        throw new Error("The connection broke");
      }
      await arrive();
      if (fate === Fate.ARRIVES_TWICE) await arrive();
      if (fate === Fate.LOST_AFTER) {
        this.#late.push({ sent, arrive });
        throw new Error("The connection broke");
      }
      if (fate !== Fate.SLOW) return undefined;
      return new Promise<void>((goOn, fail) => {
        this.#slow.push(async () => {
          await arrive().then(goOn, fail);
          await turns();
        });
      });
    };
  }

  /** A check that was refused is decided anew each time, and everything else counts once. */
  async #count(sent: Sent<unknown>): Promise<void> {
    const { first } = sent;
    const isRefusal = typeof first === "object" && (first as StoreAnswer).admitted === false;
    if (first === undefined || isRefusal) sent.first = (await sent.inMemory()) ?? "done";
  }

  async #step(): Promise<void> {
    const random = this.#random;
    const draw = random.next();
    if (draw < 0.4) return this.#check();
    if (draw < 0.65) return this.#finish();
    if (draw < 0.75) return this.#sendAgain();
    if (draw < 0.83) return this.#arriveLate();
    if (draw < 0.88) return this.#goOn();
    if (draw < 0.91) return this.#pause();
    if (draw < 0.94) return this.#reset();
    const ms = random.pick(1, 40, 700, 9_000, 20_000);
    this.notes.push(`${ms} ms pass`);
    vi.setSystemTime(Date.now() + ms);
  }

  async #check(): Promise<void> {
    const random = this.#random;
    const limits = this.#limits
      .filter(() => random.chance(0.4))
      .map((limit) => ({ ...limit, units: random.int(0, 2), enforced: random.chance(0.8) }));
    if (limits.length === 0) return;
    const [process, store] = this.#drawProcess();
    const check = { process, number: ++this.#number, limits, placeLastsMs: 1e9 };
    const what = `check ${check.number} of ${process} at ${limits.map(({ key, units, enforced }) => `${units} of ${key}${enforced ? "" : ", which watches"}`).join(" and ")}`;
    const sent = this.#create(
      what,
      (sending) => store.check(check, sending),
      () => this.#reference.check(check, call),
    );
    this.#open.push({ check, sent });
    await this.#sendOne(sent);
  }

  /** Ends the places of a check and corrects what it cost, once its answer is known. */
  async #finish(): Promise<void> {
    const known = this.#open.filter(({ sent }) => sent.heard?.admitted);
    const chosen = known[this.#random.int(0, Math.max(0, known.length - 1))];
    if (chosen === undefined) return;
    this.#open.splice(this.#open.indexOf(chosen), 1);
    const { check, sent: checked } = chosen;
    const charged = check.limits.flatMap((limit, i) =>
      checked.heard?.limits[i]?.charged ? [{ limit, i, cost: this.#random.int(0, 3) }] : [],
    );
    if (charged.length === 0) return;
    // Each store gets the marks that it gave itself.
    const parts = (answer: StoreAnswer | undefined) =>
      charged.map(({ limit, i, cost }) => ({ limit, cost, mark: answer?.limits[i]?.mark ?? "" }));
    const finish = { process: check.process, number: ++this.#number, check: check.number };
    const store = this.#stores[processes.indexOf(check.process)] as Store;
    const what = `finish ${finish.number} of check ${check.number}, which cost ${charged.map(({ cost }) => cost).join(", ")}`;
    await this.#sendOne(
      this.#create(
        what,
        (sending) => store.finish({ ...finish, parts: parts(checked.heard) }, sending),
        () => this.#reference.finish({ ...finish, parts: parts(checked.first) }, call),
      ),
    );
  }

  async #pause(): Promise<void> {
    const [process, store] = this.#drawProcess();
    const limit = this.#random.pick(...this.#limits.slice(0, 2));
    const pause = { process, number: ++this.#number, limit, ms: this.#random.int(1, 30_000) };
    await this.#sendOne(
      this.#create(
        `pause ${pause.number} of ${limit.key} for ${pause.ms} ms`,
        (sending) => store.pause(pause, sending),
        () => this.#reference.pause(pause, call),
      ),
    );
  }

  async #reset(): Promise<void> {
    const [process, store] = this.#drawProcess();
    const limits = this.#limits.filter(() => this.#random.chance(0.4));
    if (limits.length === 0) return;
    const reset = { process, number: ++this.#number, limits };
    await this.#sendOne(
      this.#create(
        `reset ${reset.number} of ${limits.map(({ key }) => key).join(" and ")}`,
        (sending) => store.reset(reset, sending),
        () => this.#reference.reset(reset, call),
      ),
    );
  }

  /** An app, or the limiter itself, asks again for what had no answer. */
  async #sendAgain(): Promise<void> {
    const unanswered = this.#sent.filter(
      ({ isAnswered, sentAt }) => !isAnswered && Date.now() - sentAt < LATEST_COPY_MS,
    );
    const sent = unanswered[this.#random.int(0, Math.max(0, unanswered.length - 1))];
    if (sent !== undefined) await this.#sendOne(sent, "again ");
  }

  async #arriveLate(): Promise<void> {
    const [late] = this.#late.splice(this.#random.int(0, Math.max(0, this.#late.length - 1)), 1);
    if (late === undefined || Date.now() - late.sent.sentAt > LATEST_COPY_MS) return;
    this.notes.push(`a late copy of ${late.sent.what}`);
    await late.arrive();
  }

  async #goOn(): Promise<void> {
    const [goOn] = this.#slow.splice(this.#random.int(0, Math.max(0, this.#slow.length - 1)), 1);
    if (goOn === undefined) return;
    this.notes.push("a slow call goes on");
    await goOn();
  }

  async #sendOne(sent: Sent<unknown>, which = ""): Promise<void> {
    const fates = Object.values(Fate);
    const fate = this.#random.chance(0.5) ? Fate.ANSWERED : this.#random.pick(...fates);
    this.notes.push(`${which}${sent.what}: ${fate}`);
    this.#fate = fate;
    this.#underWay = sent;
    const giveUp = new AbortController();
    const answered = sent.send(giveUp).then(
      (answer) => {
        sent.isAnswered = true;
        sent.heard = answer;
        expect(facts(answer), sent.what).toEqual(facts(sent.first));
      },
      (error: Error) => {
        if (error.message !== "The connection broke") throw error;
      },
    );
    this.#underWay = undefined;
    if (fate !== Fate.SLOW) return answered;
    answered.catch((error: unknown) => this.#failures.push(error));
    await turns();
    giveUp.abort();
  }

  readonly #failures: unknown[] = [];

  #create<Answer>(
    what: string,
    send: (call: StoreCall) => Promise<Answer>,
    inMemory: () => Promise<Answer>,
  ): Sent<Answer> {
    const sent: Sent<Answer> = { what, sentAt: Date.now(), send, inMemory, isAnswered: false };
    this.#sent.push(sent as Sent<unknown>);
    return sent;
  }

  async #compare(): Promise<void> {
    if (this.#failures.length > 0) throw this.#failures[0];
    const [, store] = this.#drawProcess();
    const [seen, expected] = [store, this.#reference].map(async (asked) =>
      (await asked.inspect(this.#limits, call)).map(withoutRest),
    );
    expect(await seen).toEqual(await expected);
  }

  #drawProcess(): readonly [string, Store] {
    const i = this.#random.int(0, processes.length - 1);
    return [processes[i] as string, this.#stores[i] as Store];
  }
}

/** Of a check that arrived again: the time that counted decides about these, and all else is as it is now. */
function facts(answer: unknown): unknown {
  if (answer === undefined) return "done";
  if (Array.isArray(answer)) return answer.map(readMark);
  if (typeof answer !== "object") return answer;
  const { admitted, limits } = answer as StoreAnswer;
  return {
    admitted,
    limits: limits.map(({ charged, mark }) => ({ charged, mark: readMark(mark) })),
  };
}

/** Sums of fractions can leave a rest so small that a time of today can't say when it is gone. */
function withoutRest(look: StoreLimitAnswer): StoreLimitAnswer {
  return look.fullAgainMs === 1 ? { ...look, fullAgainMs: 0 } : look;
}

/** That of a quota says when it was charged. `memory()` forgets sooner that nothing was used, and then says a later time. */
function readMark(mark: string): readonly string[] {
  const parts = mark.split(":");
  return parts.length === 3 ? [parts[0] as string, parts[2] as string] : parts;
}

/** Until everything that is on its way has arrived. */
async function turns(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

it("a call counts once, however often it arrives and whenever its copies do", async () => {
  for (let seed = 1; seed <= RUNS; seed++) {
    const world = new World(randomFrom(seed));
    try {
      await world.run();
    } catch (error) {
      throw new Error(`Seed ${seed}:\n${world.notes.slice(-40).join("\n")}`, { cause: error });
    }
  }
});
