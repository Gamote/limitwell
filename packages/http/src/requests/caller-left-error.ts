/** Of nginx, for a client that closed the connection before its answer. HTTP itself has no status for this. */
export const CLIENT_CLOSED_REQUEST = 499;

/**
 * One for each request, since an error handler of the app may write on it. Without its trace, which would stand in the log
 * for everybody who leaves, and which leads only to here.
 */
export function makeCallerLeftError(message: string): Error {
  const error = new Error(message);
  return Object.assign(error, { statusCode: CLIENT_CLOSED_REQUEST, stack: String(error) });
}

/** Has work stopped at the signal that a limit gave it? Some work of Node puts the reason into an error of its own. */
export function isCallerLeftError(error: unknown): boolean {
  const { cause } = (error ?? {}) as { readonly cause?: unknown };
  return [error, cause].some(
    (one) => (one as { statusCode?: unknown } | undefined)?.statusCode === CLIENT_CLOSED_REQUEST,
  );
}
