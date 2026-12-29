/**
 * A place on every request for something that belongs to it. A `WeakMap` would do the same, but each request in it costs
 * several times what everything else costs that is done for a simple limit.
 */
export class RequestField<Kept extends object> {
  /** For a framework that wants to know of it before the first request. The field works without that as well. */
  readonly key: symbol;

  constructor(name: string) {
    this.key = Symbol(name);
  }

  get(request: object): Kept | undefined {
    return (request as Record<symbol, Kept | null | undefined>)[this.key] ?? undefined;
  }

  set(request: object, kept: Kept): void {
    (request as Record<symbol, Kept>)[this.key] = kept;
  }

  forget(request: object): void {
    (request as Record<symbol, undefined>)[this.key] = undefined;
  }
}
