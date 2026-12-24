/**
 * Thrown while the program starts, for a setting that can't work. The message says what to write instead.
 * After the start it only comes for a mistake in the code of the app: what the types refuse too, such as the name of a
 * limit that doesn't exist, and a time that `close` can't use.
 */
export class LimitError extends Error {
  override readonly name = "LimitError";
}
