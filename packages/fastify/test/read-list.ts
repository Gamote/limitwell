/** One part of a header: a name, and what is said about it. */
export interface ListItem {
  readonly name: string;
  readonly [key: string]: string | number;
}

const NAME = /"((?:[ !#-[\]-~]|\\["\\])*)"/y;
const PARAMETER = /; *([a-z*][a-z0-9_.*-]*)=(-?\d{1,15})(?![\d.])/y;
const COMMA = /[ \t]*,[ \t]*/y;

/** Reads a header as strictly as RFC 9651 wants it: a List of Strings, whose parameters are whole numbers. */
export function readList(header: string): readonly ListItem[] {
  let at = 0;
  const read = (what: RegExp) => {
    what.lastIndex = at;
    const found = what.exec(header);
    if (found !== null) at = what.lastIndex;
    return found;
  };
  const items: ListItem[] = [];
  do {
    const name = read(NAME)?.[1];
    if (name === undefined) throw new Error(`No name at ${at} of ${header}`);
    const item: Record<string, number> = {};
    for (let found = read(PARAMETER); found !== null; found = read(PARAMETER)) {
      const [, key = "", value] = found;
      if (key in item) throw new Error(`"${key}" twice in ${header}`);
      item[key] = Number(value);
    }
    items.push({ ...item, name });
  } while (read(COMMA) !== null);
  if (at !== header.length) throw new Error(`Something else at ${at} of ${header}`);
  return items;
}
