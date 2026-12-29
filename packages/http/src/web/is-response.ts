/** Not with `instanceof`, since a server may put a class of its own in place of the one that `fetch` gives. */
export function isResponse(given: unknown): given is Response {
  return Object.prototype.toString.call(given) === "[object Response]";
}
