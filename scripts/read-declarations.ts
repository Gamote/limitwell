import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export interface Argument {
  readonly name: string;
  readonly mayBeLeftOut: boolean;
  /** As it is written in the declaration. */
  readonly type: string;
}

const COMMENT = /\/\*.*?\*\//gs;
const OPENING = "([{<";
const CLOSING = ")]}>";

/** The part of `text` inside the bracket that opens at `from`. */
function insideBracket(text: string, from: number): string {
  let depth = 0;
  for (let at = from; at < text.length; at++) {
    if (text.startsWith("=>", at)) at++;
    else if (OPENING.includes(text.charAt(at))) depth++;
    else if (CLOSING.includes(text.charAt(at)) && --depth === 0) return text.slice(from + 1, at);
  }
  return "";
}

/** Splits at the commas that stand in no bracket. */
function splitAtCommas(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let at = 0; at < text.length; at++) {
    if (OPENING.includes(text.charAt(at))) at += insideBracket(text, at).length + 1;
    else if (text.charAt(at) === ",") {
      parts.push(text.slice(start, at));
      start = at + 1;
    }
  }
  return [...parts, text.slice(start)].map((part) => part.trim()).filter((part) => part !== "");
}

/** The arguments of the declaration whose name ends at `from`. */
function readArguments(text: string, from: number): Argument[] {
  const at = text.charAt(from) === "<" ? from + insideBracket(text, from).length + 2 : from;
  return splitAtCommas(insideBracket(text, at)).map((argument) => {
    const [, rest = "", called = "", mark = "", type = ""] =
      /^(\.\.\.)?\[?(\w+)\]?(\?)?: (.*)$/s.exec(argument) ?? [];
    // Options come as the rest of the arguments when only some limits need them.
    return { name: called, mayBeLeftOut: rest !== "" || mark !== "", type };
  });
}

/**
 * What the `.d.ts` files of a package say about the arguments of its functions. The compiler can compare types, but it
 * can't tell what an argument is called.
 */
export class Declarations {
  readonly #text: string;

  constructor(folder: string) {
    this.#text = readdirSync(folder, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".d.ts"))
      .map((file) => readFileSync(path.join(folder, file), "utf8").replace(COMMENT, ""))
      .join("\n");
  }

  /**
   * The arguments of a function, or with `owner` of a method in that interface. The owner may also be an object in one, as
   * in `NestLimiter.LimiterModule`, and with an empty name it is that object which is called. When something is declared
   * more than once, an argument that one of the declarations doesn't have may be left out.
   */
  argumentsOf(name: string, owner?: string): Argument[] | undefined {
    const text = owner === undefined ? this.#text : this.#membersOf(owner);
    const starts = text.matchAll(
      owner === undefined
        ? new RegExp(`export declare function ${name}(?=[<(])`, "g")
        : new RegExp(`^ {2,4}(?:readonly )?${name}(?:: )?(?=[<(])`, "gm"),
    );
    const declared = [...starts].map((start) => readArguments(text, start.index + start[0].length));
    const [longest] = declared.toSorted((a, b) => b.length - a.length);
    return longest?.map((argument, i) => ({
      ...argument,
      mayBeLeftOut: argument.mayBeLeftOut || declared.some(({ length }) => length <= i),
    }));
  }

  /** The names of what an object of this type holds: the ones written in it, and those of each type that it names. */
  propertiesOf(type: string): string[] {
    const named = [...type.matchAll(/\b[A-Z]\w+/g)].map(([name]) => this.#declarationOf(name));
    const found = [type.replace(/^\s+/gm, "  "), ...named].flatMap((text) =>
      [...text.matchAll(/^ {2}(?:readonly )?(\w+)\??:/gm)].map(([, name = ""]) => name),
    );
    return [...new Set(found)];
  }

  /** Whether an app can import this type from the package, or the package has it from somewhere else. */
  isKnownOutside(type: string): boolean {
    const isDeclared = new RegExp(`^(?:type|interface) ${type}\\b`, "m").test(this.#text);
    // They stand together in one list.
    const isExported = new RegExp(`^export (?:type )?\\{[^}]*\\b${type}\\b`, "m").test(this.#text);
    return !isDeclared || isExported;
  }

  #declarationOf(name: string): string {
    const start = new RegExp(`^(?:export )?(?:type|interface) ${name}\\b`, "m").exec(this.#text);
    if (start === null) return "";
    const rest = this.#text.slice(start.index);
    const next = rest.slice(1).search(/^(?:export|import|type|interface|declare)\b/m);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  #membersOf(owner: string): string {
    const [type, property] = owner.split(".");
    const start = this.#text.search(new RegExp(`^(?:export )?interface ${type}\\b`, "m"));
    const body = this.#text.indexOf(" {\n", start) + 1;
    const members = start === -1 ? "" : insideBracket(this.#text, body);
    if (property === undefined) return members;
    const object = members.indexOf(` ${property}: {`);
    return object === -1 ? "" : insideBracket(members, members.indexOf("{", object));
  }
}
