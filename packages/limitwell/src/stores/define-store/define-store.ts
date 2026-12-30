import {
  decideFinish,
  decideInspect,
  decidePause,
  decideRenew,
  decideReset,
  placeName,
} from "../../counting/decide.js";
import { hasPlaces } from "../../limits/limit.js";
import { LimitError } from "../../limits/limit-error.js";
import { checkFunction, readOptions } from "../../limits/own-options.js";
import { describe } from "../../reports/describe.js";
import {
  REMEMBER_CALLS_MS,
  type Store,
  type StoreAnswer,
  type StoreCall,
  type StoreCheck,
  type StoreFinish,
  type StoreLimit,
  type StoreLimitAnswer,
  type StorePause,
  type StoreRenew,
  type StoreReset,
} from "../store.js";
import { ChecksUnderWay } from "./checks-under-way.js";
import { decideStoredCheck } from "./decide-stored-check.js";
import { type Decide, SharedSteps, type Texts } from "./shared-steps.js";
import { type ChangedText, readSaved, StoredCounts, textKey } from "./stored-counts.js";

/** What `defineStore()` has to know. */
export interface DefineStoreOptions
  extends Pick<Store, "deadline" | "keptIn" | "findNotices" | "onNotice"> {
  /** What people call it, such as "Postgres". */
  readonly name: string;
  /**
   * Reads the texts under these keys, one at least, gives them to `decide`, and saves what comes back, all in one step:
   * meanwhile no other call reads or writes the same keys, also those under which there is nothing yet. The time is that
   * of the database, read after the keys were locked.
   */
  change(keys: readonly string[], decide: Decide, call: StoreCall): unknown;
}

const OPTIONS = ["name", "change", "deadline", "keptIn", "findNotices", "onNotice"] as const;

/** Makes a store out of a function that changes a few texts in one step. */
export function defineStore(options: DefineStoreOptions): Store {
  const { name, change } = readOptions(options, OPTIONS, "defineStore()");
  if (typeof name !== "string" || name === "")
    throw new LimitError(
      `The \`name\` of defineStore() is ${describe(name)}. Write what people call the store, such as "Postgres"`,
    );
  checkFunction("change", change, "(keys, decide) => …");
  return new DefinedStore(options);
}

interface Decided<Answer> {
  readonly answer: Answer;
  readonly changed: readonly ChangedText[];
}

/** What is no function stays as it is, so that `defineLimits()` can say so. */
function bindTo<Part>(options: DefineStoreOptions, part: Part): Part {
  return typeof part === "function" ? part.bind(options) : part;
}

type DecideCall<Answer> = (counts: StoredCounts, now: number) => Answer;

class DefinedStore implements Store {
  readonly name: string;
  readonly deadline: Store["deadline"];
  readonly keptIn?: NonNullable<Store["keptIn"]>;
  readonly findNotices?: NonNullable<Store["findNotices"]>;
  readonly onNotice?: NonNullable<Store["onNotice"]>;
  readonly #steps: SharedSteps;
  readonly #underWay = new ChecksUnderWay();

  constructor(options: DefineStoreOptions) {
    const { name, deadline, keptIn, findNotices, onNotice } = options;
    this.name = name;
    this.#steps = new SharedSteps(name, (keys, decide, call) => options.change(keys, decide, call));
    this.deadline = deadline;
    if (keptIn !== undefined) this.keptIn = bindTo(options, keptIn);
    if (findNotices !== undefined) this.findNotices = bindTo(options, findNotices);
    if (onNotice !== undefined) this.onNotice = bindTo(options, onNotice);
  }

  async check(check: StoreCheck, call: StoreCall): Promise<StoreAnswer> {
    this.#underWay.begin(check);
    try {
      const answer = await this.#decide(check.limits, call, (counts, now) =>
        decideStoredCheck(counts, check, now),
      );
      this.#underWay.end(check);
      return answer;
    } catch (error) {
      this.#underWay.fail(check);
      throw error;
    }
  }

  finish(finish: StoreFinish, call: StoreCall): Promise<readonly string[]> {
    const limits = finish.parts.map(({ limit }) => limit);
    const decide = (counts: StoredCounts, now: number) => decideFinish(counts.find, finish, now);
    const isCorrection = finish.parts.some(
      ({ limit, cost }) => !hasPlaces(limit.kind) && cost !== limit.units,
    );
    // To end a place once more changes nothing.
    return isCorrection
      ? this.#decideOnce(finish, limits, call, decide)
      : this.#decide(limits, call, decide);
  }

  renew(renew: StoreRenew, call: StoreCall): Promise<readonly number[]> {
    const { process, places, placeLastsMs } = renew;
    const limits = places.map(({ limit }) => limit);
    return this.#decide(limits, call, (counts, now) => {
      const lost = decideRenew(counts.find, renew, now);
      for (const { check, limit } of places)
        counts.keepPlaceUntil(limit, placeName(process, check), now + placeLastsMs);
      return lost;
    });
  }

  async pause(pause: StorePause, call: StoreCall): Promise<void> {
    await this.#decideOnce(pause, [pause.limit], call, (counts, now) => {
      decidePause(counts.find, pause, now);
      return true;
    });
  }

  inspect(limits: readonly StoreLimit[], call: StoreCall): Promise<readonly StoreLimitAnswer[]> {
    return this.#decide(limits, call, (counts, now) => decideInspect(counts.find, limits, now));
  }

  reset(reset: StoreReset, call: StoreCall): Promise<boolean> {
    return this.#decideOnce(reset, reset.limits, call, (counts, now) =>
      decideReset(counts.find, reset, now),
    );
  }

  #decide<Answer>(
    limits: readonly StoreLimit[],
    call: StoreCall,
    decide: DecideCall<Answer>,
  ): Promise<Answer> {
    return this.#change(limits.map(limitKey), call, (texts, now) => {
      const counts = this.#open(texts, now);
      return { answer: decide(counts, now), changed: counts.changes() };
    });
  }

  /** For a call that the limiter sends again when its answer was late: the first answer is kept, under a key of its own. */
  #decideOnce<Answer>(
    { process, number }: { readonly process: string; readonly number: number },
    limits: readonly StoreLimit[],
    call: StoreCall,
    decide: DecideCall<Answer>,
  ): Promise<Answer> {
    const key = textKey(`call:${process}.${number}`);
    return this.#change([key, ...limits.map(limitKey)], call, (texts, now) => {
      const first = texts.get(key);
      if (first) return { answer: readSaved(key, () => JSON.parse(first)), changed: [] };
      const counts = this.#open(texts, now);
      const answer = decide(counts, now);
      const until = Math.ceil(now + REMEMBER_CALLS_MS);
      return {
        answer,
        changed: [...counts.changes(), { key, value: JSON.stringify(answer), until }],
      };
    });
  }

  #open(texts: Texts, now: number): StoredCounts {
    return new StoredCounts(
      now,
      (key) => texts.get(key) ?? "",
      (check) => this.#underWay.mayArrive(check),
    );
  }

  async #change<Answer>(
    asked: readonly string[],
    call: StoreCall,
    decide: (texts: Texts, now: number) => Decided<Answer>,
  ): Promise<Answer> {
    let answered: () => Answer = () => {
      throw new Error("Not decided yet");
    };
    await this.#steps.run({
      keys: [...new Set(asked)],
      call,
      decide: (texts, now) => {
        try {
          const { answer, changed } = decide(texts, now);
          answered = () => answer;
          return changed;
        } catch (error) {
          answered = () => {
            throw error;
          };
          return [];
        }
      },
    });
    return answered();
  }
}

function limitKey({ key }: StoreLimit): string {
  return textKey(key);
}
