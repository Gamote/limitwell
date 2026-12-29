/** As on a host that stops an app once its answers are out: it hands on what the app still waits for. */
export function register() {
  globalThis.keptAwakeFor = 0;
  const waitUntil = (work) => {
    globalThis.keptAwakeFor += 1;
    work.finally(() => {
      globalThis.keptAwakeFor -= 1;
    });
  };
  globalThis[Symbol.for("@next/request-context")] = { get: () => ({ waitUntil }) };
}
