/** For a promise that an app gave by mistake, where nobody waits for it: its rejection would end the process. */
export function ignoreRejection(given: unknown): void {
  if (given instanceof Promise) given.catch(() => undefined);
}
