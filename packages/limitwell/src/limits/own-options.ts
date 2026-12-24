import { onlyOwn } from "../platform/plain-object.js";
import { describe } from "../reports/describe.js";
import { LimitError } from "./limit-error.js";

/**
 * The options that the app itself wrote, by their names. One that nobody knows throws, and what somebody
 * has put on `Object.prototype` isn't seen. `where` begins the sentence of the error, such as "rate()".
 */
export function readOptions<Name extends string>(
  options: unknown,
  names: readonly Name[],
  where: string,
): Partial<Readonly<Record<Name, unknown>>> {
  const own: Partial<Record<Name, unknown>> = Object.create(null);
  if (options === undefined) return own;
  return Object.assign(own, checkOptions(options, names, where));
}

/** The same for options that come with every request, so they are only copied when it is needed. */
export function checkOptions<Options>(
  options: Options,
  names: readonly string[],
  where: string,
): Options {
  const given = typeof options === "object" && options !== null ? Object.keys(options) : [];
  if (given.length === 0 ? !hasNames(options) : Array.isArray(options))
    throw new LimitError(
      `${where} takes its options as an object, such as { ${names[0]}: … }, and not as ${describe(options)}`,
    );
  for (const name of given)
    if (!names.includes(name))
      throw new LimitError(`${where} has no option "${name}". It has ${names.join(", ")}`);
  return onlyOwn(options);
}

/** Where the types are gone, the answer of a function is easily written instead of the function. */
export function checkFunction(name: string, value: unknown, example: string): void {
  if (typeof value !== "function")
    throw new LimitError(`\`${name}\` is ${describe(value)}. Write a function, such as ${example}`);
}

/** An object with a value for each name. A list or a promise has none, and would pass for an empty one. */
export function hasNames(value: unknown): value is object {
  const isObject = typeof value === "object" && value !== null;
  return isObject && !Array.isArray(value) && !(value instanceof Promise);
}
