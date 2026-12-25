import { type Duration, LimitKind, memory } from "../src/index.ts";
import { hasPlaces } from "../src/limits/limit.ts";
import {
  NoConnection,
  type Store,
  type StoreAnswer,
  type StoreCheck,
  type StoreFinish,
  type StoreLimit,
  type StoreLimitAnswer,
  type StorePause,
  type StoreRenew,
  type StoreReset,
} from "../src/store.ts";

interface Place {
  readonly process: string;
  readonly check: number;
  readonly limit: StoreLimit;
  endsAt: number;
}

/** What becomes of a call to the store. */
export const Network = {
  UP: "UP",
  /** The store never hears of it. */
  HANGS: "HANGS",
  FAILS: "FAILS",
  NO_CONNECTION: "NO_CONNECTION",
  /** The store does it, and its answer is lost. */
  LOSES_ANSWERS: "LOSES_ANSWERS",
  /** Without room, as a Redis can be: it charges nobody, and goes on to refuse, to read and to take away. */
  FULL: "FULL",
} as const;
export type Network = (typeof Network)[keyof typeof Network];

/** Stands for a database that several processes share: the counts of `memory()`, behind a network that a test can break. */
export class BreakableStore implements Store {
  readonly name = "Database";
  readonly deadlineMs = 500;
  readonly deadline: Duration = { milliseconds: this.deadlineMs };
  network: Network = Network.UP;
  /** How long an answer is on its way. */
  answersAfterMs = 0;
  /** By the name of a call, how long it is on its way until the store hears of it. */
  arrivesAfterMs: Readonly<Record<string, number>> = {};
  /** The names of the calls that were sent. */
  readonly calls: string[] = [];
  readonly keys = new Set<string>();
  readonly checks: StoreCheck[] = [];
  #counts = memory();
  /** A shared store knows a call that arrives twice, which the store of one process never sees. */
  readonly #finished = new Map<string, Promise<readonly string[]>>();
  /** In `memory()` a place lives as long as its process. In a shared store it ends when nobody renews it. */
  readonly #places = new Map<string, Place>();

  /** As another process of the app holds it, which may have a limiter of the same name. */
  forOtherProcess(): this {
    return new Proxy(this, {
      get: (store, name) => {
        const value = Reflect.get(store, name);
        return typeof value === "function" ? value.bind(store) : value;
      },
    });
  }

  /** Started again without its data. */
  loseEverything(): void {
    this.#counts = memory();
    this.#places.clear();
  }

  check(check: StoreCheck): Promise<StoreAnswer> {
    this.checks.push(check);
    for (const { key } of check.limits) this.keys.add(key);
    return this.#send("check", async (counts, call) => {
      await this.#endOldPlaces(check.limits);
      if (this.network === Network.FULL) {
        const seen = await counts.inspect(check.limits, call);
        if (seen.every(({ room }, at) => room || !check.limits[at]?.enforced)) throw OUT_OF_MEMORY;
      }
      const answer = await counts.check(check, call);
      if (answer.admitted)
        this.#keep(
          check,
          check.limits.map((limit) => ({ check: check.number, limit })),
        );
      return answer;
    });
  }

  finish(finish: StoreFinish): Promise<readonly string[]> {
    if (new Set(finish.parts.map(({ limit }) => limit.key)).size < finish.parts.length)
      throw new Error("One count twice in one call");
    return this.#send("finish", (counts, call) => {
      const isCorrection = finish.parts.some(
        ({ limit, cost }) => !hasPlaces(limit.kind) && cost !== limit.units,
      );
      if (this.network === Network.FULL && isCorrection) throw OUT_OF_MEMORY;
      const name = `${finish.process} ${finish.number}`;
      const known = this.#finished.get(name);
      if (known !== undefined) return known;
      for (const { limit } of finish.parts) this.#places.delete(placeKey(finish, limit));
      const answer = counts.finish(finish, call);
      this.#finished.set(name, answer);
      return answer;
    });
  }

  renew(renew: StoreRenew): Promise<readonly number[]> {
    if (renew.places.length > 100) throw new Error("More than 100 places in one call");
    return this.#send("renew", async (counts, call) => {
      const gone = await counts.renew(renew, call);
      this.#keep(
        renew,
        renew.places.filter(({ putBack }, at) => putBack || !gone.includes(at)),
      );
      return gone;
    });
  }

  pause(pause: StorePause): Promise<void> {
    return this.#send("pause", (counts, call) => {
      if (this.network === Network.FULL) throw OUT_OF_MEMORY;
      return counts.pause(pause, call);
    });
  }

  inspect(limits: readonly StoreLimit[]): Promise<readonly StoreLimitAnswer[]> {
    if (limits.length > 100) throw new Error("More than 100 limits in one call");
    return this.#send("inspect", async (counts, call) => {
      await this.#endOldPlaces(limits);
      return counts.inspect(limits, call);
    });
  }

  reset(reset: StoreReset): Promise<boolean> {
    return this.#send("reset", (counts, call) => counts.reset(reset, call));
  }

  #keep(
    { process, placeLastsMs }: Pick<StoreRenew, "process" | "placeLastsMs">,
    places: readonly Pick<Place, "check" | "limit">[],
  ): void {
    for (const { check, limit } of places) {
      if (!hasPlaces(limit.kind)) continue;
      const place = { process, check, limit, endsAt: Date.now() + placeLastsMs };
      this.#places.set(placeKey(place, limit), place);
    }
  }

  /**
   * When somebody asks there. Until then a place can still be renewed. An attempt of which nobody told how it ended has
   * failed.
   */
  async #endOldPlaces(asked: readonly StoreLimit[]): Promise<void> {
    const keys = new Set(asked.map(({ key }) => key));
    for (const [key, { process, check, limit, endsAt }] of this.#places) {
      if (endsAt > Date.now() || !keys.has(limit.key)) continue;
      this.#places.delete(key);
      const cost = limit.kind === LimitKind.FAILURES ? limit.units : 0;
      await this.#counts.finish(
        { process, number: 0, check, parts: [{ limit, mark: "", cost }] },
        CALL,
      );
    }
  }

  async #send<T>(name: string, ask: (counts: Store, call: StoreCallOfMemory) => Promise<T>) {
    this.calls.push(name);
    const { network, answersAfterMs } = this;
    if (network === Network.FAILS) throw new Error("READONLY");
    if (network === Network.NO_CONNECTION) throw new NoConnection("ECONNREFUSED");
    if (network === Network.HANGS) return new Promise<T>(() => undefined);
    const { [name]: arrivesAfterMs = 0 } = this.arrivesAfterMs;
    if (arrivesAfterMs > 0) await new Promise((resolve) => setTimeout(resolve, arrivesAfterMs));
    const answer = await ask(this.#counts, CALL);
    if (network === Network.LOSES_ANSWERS) return new Promise<T>(() => undefined);
    if (answersAfterMs > 0) await new Promise((resolve) => setTimeout(resolve, answersAfterMs));
    return answer;
  }
}

const OUT_OF_MEMORY = new Error("OOM command not allowed when used memory > 'maxmemory'");

type StoreCallOfMemory = Parameters<Store["check"]>[1];

/** Memory has no use for the call that a shared store can give up. */
const CALL: StoreCallOfMemory = { signal: new AbortController().signal };

function placeKey(
  { process, check }: { readonly process: string; readonly check: number },
  { key }: StoreLimit,
): string {
  return `${process} ${check} ${key}`;
}
