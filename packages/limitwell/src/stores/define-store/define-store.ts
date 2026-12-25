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
import { type ChangedText, readSaved, StoredCounts, textKey } from "./stored-counts.js";

/**
 * Says what has to be saved. It takes the text under each key, in the order of the keys, with `null` or `undefined` where
 * there is none, and the time in milliseconds since 1970. It waits for nothing and changes nothing by itself, so a
 * transaction that has to begin anew calls it again.
 */
export type Decide = (values: readonly unknown[], now: number) => readonly ChangedText[];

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

/** In milliseconds that is 1973, and in seconds the year 5138. */
const LEAST_TIME = 1e11;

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
  readonly #options: DefineStoreOptions;
  readonly #underWay = new ChecksUnderWay();

  constructor(options: DefineStoreOptions) {
    const { name, deadline, keptIn, findNotices, onNotice } = options;
    this.name = name;
    this.#options = options;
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

  /**
   * The last run of `decide` counts. It throws nothing inside of `change`, or a store would have to undo its step for a
   * mistake that has nothing to do with it.
   */
  async #change<Answer>(
    asked: readonly string[],
    call: StoreCall,
    decide: (texts: Texts, now: number) => Decided<Answer>,
  ): Promise<Answer> {
    // In the same order for everybody, so that two calls never wait for each other.
    const keys = [...new Set(asked)].sort();
    let whenDone = (): Answer => {
      throw new Error(`The \`change\` of ${this.name} came back without a call of \`decide\``);
    };
    const run: Decide = (values, now) => {
      try {
        const texts = this.#readGiven(keys, values, now);
        const { answer, changed } = decide(texts, now);
        whenDone = () => answer;
        return changed;
      } catch (error) {
        whenDone = () => {
          throw error;
        };
        return [];
      }
    };
    await this.#options.change(keys, run, call);
    return whenDone();
  }

  #readGiven(keys: readonly string[], values: unknown, now: unknown): Texts {
    const given = `The \`change\` of ${this.name} gave \`decide\``;
    if (!Array.isArray(values) || values.length !== keys.length)
      throw new Error(
        `${given} ${Array.isArray(values) ? `${values.length} texts` : describe(values)} for ${keys.length} keys. It takes a list with the text under each key, in the order of the keys, and null where there is none`,
      );
    if (typeof now !== "number" || !Number.isFinite(now))
      throw new Error(
        `${given} ${describe(now)} as the time. It takes a number, the milliseconds since 1970`,
      );
    if (now < LEAST_TIME)
      throw new Error(
        `${given} ${now} as the time, which seems to be in seconds. It takes milliseconds`,
      );
    return new Map(keys.map((key, i) => [key, this.#readValue(key, values[i])]));
  }

  /** A column that isn't for text gives back something else, such as one for JSON. */
  #readValue(key: string, value: unknown): string {
    if (typeof value === "string") return value;
    if (value === null || value === undefined) return "";
    throw new Error(
      `The \`change\` of ${this.name} gave \`decide\` ${typeof value === "object" ? "an object" : `a ${typeof value}`} for the key ${key}. It takes the text as it was saved, so keep it in a column for text`,
    );
  }
}

/** What was read under each key. Empty where there is nothing. */
type Texts = ReadonlyMap<string, string>;

function limitKey({ key }: StoreLimit): string {
  return textKey(key);
}
