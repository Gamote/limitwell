/**
 * What `inspect` and `reset` reject with when the store is away, or gave no answer that can be used. `cause` is the error
 * of the store. `take`, `run` and `hold` never reject for that: there each limit does what its `whenStoreDown` says.
 */
export class StoreDownError extends Error {
  override readonly name = "StoreDownError";
  constructor(cause: unknown) {
    super(
      "The store is away, or gave no answer that can be used. Ask again in a few seconds. `cause` says what happened",
      { cause },
    );
  }
}
