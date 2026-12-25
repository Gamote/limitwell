import { LimitError } from "../limits/limit-error.js";
import { NoConnection, type Store, type StoreNotice } from "./store.js";

/** Where a limiter hears what its store says. `limit` is one of its limits, or absent when it is about all of them. */
export type Hear = (message: string, limit: string | undefined) => void;

/** The names of limiters, each with that of its counts. By the client that leads there, or else by the store. */
const namesInUse = new WeakMap<object, Set<string>>();
const usersOfStores = new WeakMap<Store, StoreUsers>();

/** The limiters of this process that use one store. No two of them have one name, and each hears what the store says. */
export class StoreUsers {
  /** Is the store to be asked for its notices after its next answer? */
  mayHaveNotices = false;
  readonly #store: Store;
  readonly #names: Set<string>;
  readonly #place: string;
  /** By the name of the limiter. */
  readonly #hearing = new Map<string, Hear>();
  readonly #tell: StoreNotice = (message, about) => {
    if (about !== undefined) return this.#hearing.get(about.limiter)?.(message, about.limit);
    for (const hear of this.#hearing.values()) hear(message, undefined);
  };

  /** The same for each limiter that uses this store. */
  static find(store: Store): StoreUsers {
    const known = usersOfStores.get(store);
    if (known !== undefined) return known;
    const users = new StoreUsers(store);
    usersOfStores.set(store, users);
    return users;
  }

  private constructor(store: Store) {
    this.#store = store;
    const { client, name } = store.keptIn?.() ?? { client: store, name: "" };
    this.#names = namesInUse.get(client) ?? new Set();
    namesInUse.set(client, this.#names);
    this.#place = name;
    store.onNotice?.(this.#tell);
  }

  /** Throws when the name is taken. Answers how to leave, which is done once. */
  join(limiter: string, hear: Hear): () => void {
    // No name of a limiter has a colon.
    const name = `${this.#place}:${limiter}`;
    if (this.#names.has(name))
      throw new LimitError(
        `Two sets of limits called "${limiter}" would use the same counts. Give one of them a name: defineLimits({ ... }, { name: "jobs", store })`,
      );
    this.#names.add(name);
    this.#hearing.set(limiter, hear);
    this.mayHaveNotices = true;
    return () => {
      this.#names.delete(name);
      this.#hearing.delete(limiter);
    };
  }

  /** One limiter asks for all, and nobody asks again meanwhile. Whatever else fails than the connection would fail each time. */
  async findNotices(): Promise<void> {
    this.mayHaveNotices = false;
    try {
      const notices = await this.#store.findNotices?.();
      for (const message of notices ?? []) this.#tell(message);
    } catch (error) {
      if (error instanceof NoConnection) this.mayHaveNotices = true;
    }
  }
}
