/** Known to every copy of this package, since an app can have two versions of it installed. */
const isMarked = Symbol.for("limitwell.beforeHandler");

/** The same function, marked for a limit that is asked right before the handler. */
export function markBeforeHandler<Fn extends (request: never) => unknown>(fn: Fn): Fn {
  const marked = (request: never) => fn(request);
  return Object.assign(marked, { [isMarked]: true }) as unknown as Fn;
}

export function isAskedBeforeHandler(fn: unknown): boolean {
  return typeof fn === "function" && isMarked in fn;
}
