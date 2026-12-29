/**
 * A method of ours for a request, an answer or a stream, to be written in place of the one from before, which `wrap` gets.
 *
 * V8 expects a function that is written straight into a property to live as long as the program. One for each request
 * would then keep everything that it leads to in memory until a full collection, so ours comes out of a call.
 */
export function wrapMethod<Method>(method: Method, wrap: (method: Method) => Method): Method {
  return wrap(method);
}

/** Answers with a function that says whether one of these methods of `target` was called since now. */
export function watchCalls(target: object, names: readonly string[]): () => boolean {
  const methods = target as Record<string, ((...all: unknown[]) => unknown) | undefined>;
  let wasCalled = false;
  for (const name of names) {
    const method = methods[name];
    if (method === undefined) continue;
    methods[name] = wrapMethod(method, (call) => (...all) => {
      wasCalled = true;
      return Reflect.apply(call, target, all);
    });
  }
  return () => wasCalled;
}
