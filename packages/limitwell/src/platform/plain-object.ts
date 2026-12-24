/**
 * What an object has to which nobody gave anything. That is nothing, until a library that merges what a request sent has
 * let it write onto `Object.prototype`. From then on every object seems to have it, and a value that is found here too
 * doesn't come from the app.
 */
export const plainObject: Readonly<Record<string, unknown>> = {};

/** Only what somebody gave to the object itself. It is copied when a plain object has something too, and else never. */
export function onlyOwn<Given>(given: Given): Given {
  for (const _ in plainObject) return Object.assign(Object.create(null), given);
  return given;
}
