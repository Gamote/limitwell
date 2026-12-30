import { describe } from "../../reports/describe.js";
import type { StoreCall } from "../store.js";
import type { ChangedText } from "./stored-counts.js";

/**
 * Says what has to be saved. It takes the text under each key, in the order of the keys, with `null` or `undefined` where
 * there is none, and the time in milliseconds since 1970. It waits for nothing and changes nothing by itself, so a
 * transaction that has to begin anew calls it again.
 */
export type Decide = (values: readonly unknown[], now: number) => readonly ChangedText[];

type Change = (keys: readonly string[], decide: Decide, call: StoreCall) => unknown;

/** What was read under each key. Empty where there is nothing. */
export type Texts = ReadonlyMap<string, string>;

export interface AskedChange {
  readonly keys: readonly string[];
  /** It throws nothing, or the others in its step would fail with it. */
  readonly decide: (texts: Texts, now: number) => readonly ChangedText[];
  readonly call: StoreCall;
}

interface WaitingChange extends AskedChange {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

/** As many connections as the pools of most databases have. */
const STEPS_AT_ONCE = 10;
/** Some databases take no more than 100 rows in one step. A change with more keys goes alone. */
const KEYS_IN_A_STEP = 50;

/** In milliseconds that is 1973, and in seconds the year 5138. */
const LEAST_TIME = 1e11;

/**
 * Brings changes to the database in steps. Two that need the same key would only wait for each other there. So the second
 * waits here until the first is through, and then goes together with others that wait. None joins a step that was sent,
 * since the time in it may be older than the change.
 */
export class SharedSteps {
  readonly #name: string;
  readonly #change: Change;
  /** The keys of all steps that run. */
  readonly #busy = new Set<string>();
  #running = 0;
  #waiting: WaitingChange[] = [];
  /** Their keys. Whoever needs one of these comes after them. */
  #waitedFor = new Set<string>();

  constructor(name: string, change: Change) {
    this.#name = name;
    this.#change = change;
  }

  run(asked: AskedChange): Promise<void> {
    return new Promise((resolve, reject) => {
      const change = { ...asked, resolve, reject };
      if (this.#running < STEPS_AT_ONCE && this.#isFree(asked.keys)) void this.#runStep([change]);
      else this.#wait(change);
    });
  }

  #isFree(keys: readonly string[]): boolean {
    return !keys.some((key) => this.#busy.has(key) || this.#waitedFor.has(key));
  }

  #wait(change: WaitingChange): void {
    this.#waiting.push(change);
    for (const key of change.keys) this.#waitedFor.add(key);
  }

  async #runStep(changes: readonly WaitingChange[]): Promise<void> {
    // In the same order for everybody, so that two steps never wait for each other.
    const keys = [...new Set(changes.flatMap((change) => change.keys))].sort();
    this.#running++;
    for (const key of keys) this.#busy.add(key);
    let isOver = false;
    const end = () => {
      if (isOver) return;
      isOver = true;
      this.#running--;
      for (const key of keys) this.#busy.delete(key);
      this.#goOn();
    };
    const { decide, check } = this.#decideAll(keys, changes);
    // The one that came last waits longest. Once it has given up too, a step without an answer holds up nobody.
    const { call } = changes.at(-1) as WaitingChange;
    call.signal.addEventListener("abort", end);
    try {
      await this.#change(keys, decide, call);
      check();
      for (const { resolve } of changes) resolve();
    } catch (error) {
      for (const { reject } of changes) reject(error);
    }
    call.signal.removeEventListener("abort", end);
    end();
  }

  #goOn(): void {
    while (this.#running < STEPS_AT_ONCE) {
      const next = this.#takeNext();
      if (next.length === 0) return;
      void this.#runStep(next);
    }
  }

  /** The oldest that wait for no other one, and all that fit into one step with it. */
  #takeNext(): readonly WaitingChange[] {
    const waiting = this.#waiting;
    this.#waiting = [];
    this.#waitedFor = new Set();
    const next: WaitingChange[] = [];
    const keys = new Set<string>();
    for (const change of waiting) {
      const more = change.keys.filter((key) => !keys.has(key));
      const fits = next.length === 0 || keys.size + more.length <= KEYS_IN_A_STEP;
      if (change.call.signal.aborted) change.reject(change.call.signal.reason);
      else if (fits && this.#isFree(change.keys)) {
        next.push(change);
        for (const key of more) keys.add(key);
      } else this.#wait(change);
    }
    return next;
  }

  /** The last run of `decide` counts. It throws nothing inside of the step, which would have to be undone for it. */
  #decideAll(keys: readonly string[], changes: readonly WaitingChange[]) {
    let mistake: unknown = new Error(
      `The \`change\` of ${this.#name} came back without a call of \`decide\``,
    );
    const decide: Decide = (values, now) => {
      try {
        const texts = this.#readGiven(keys, values, now);
        const changed = new Map<string, ChangedText>();
        for (const change of changes)
          for (const row of change.decide(texts, now)) {
            texts.set(row.key, row.value);
            changed.set(row.key, row);
          }
        mistake = undefined;
        return [...changed.values()];
      } catch (error) {
        mistake = error;
        return [];
      }
    };
    const check = () => {
      if (mistake !== undefined) throw mistake;
    };
    return { decide, check };
  }

  #readGiven(keys: readonly string[], values: unknown, now: unknown): Map<string, string> {
    const given = `The \`change\` of ${this.#name} gave \`decide\``;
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
      `The \`change\` of ${this.#name} gave \`decide\` ${typeof value === "object" ? "an object" : `a ${typeof value}`} for the key ${key}. It takes the text as it was saved, so keep it in a column for text`,
    );
  }
}
