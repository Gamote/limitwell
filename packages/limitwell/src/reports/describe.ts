import { ignoreRejection } from "../platform/promises.js";

/** The most of a text of the app that a message repeats. */
const SHOWN = 60;
/** The most of what an error says. */
const SHOWN_OF_ERROR = 1000;
/**
 * More of a text than is shown, so that a password is known as one where the message is cut. Not all of it, since a
 * stranger can send a very long one.
 */
const LOOKED_THROUGH = 5000;
/** How far an error is followed to its cause, since causes can go in a circle. */
const CAUSES_READ = 10;

/**
 * A value of the app as it stands in a message. It can be anything, also what throws when it is turned into text. Nobody
 * waits for a promise that has to be described, so its rejection is caught here.
 */
export function describe(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(withoutPasswords(value).slice(0, SHOWN));
  if (Array.isArray(value)) return "a list";
  if (value instanceof Promise) {
    ignoreRejection(value);
    return "a promise";
  }
  if (typeof value === "object" && value !== null) return "an object";
  if (typeof value === "function") return "a function";
  return String(value).slice(0, SHOWN);
}

/**
 * An address without its user and password, which a client may repeat in what it throws, and an app may hand over in place
 * of a client. Both can hold any character, also "/" and "@", so all goes up to the last "@" before a space.
 */
function withoutPasswords(text: string): string {
  return text.slice(0, LOOKED_THROUGH).replace(/\/\/[^ ]+/g, (address) => {
    const end = address.lastIndexOf("@");
    return end === -1 ? address : `//***${address.slice(end)}`;
  });
}

/**
 * A message is one line in a log and reads as it was written, whatever stands in it. Otherwise a caller could add lines of
 * their own, or turn the direction of the text, in a name or in what an error of the app repeats.
 */
export function onOneLine(message: string): string {
  return message.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, (character) => {
    const escaped = JSON.stringify(character).slice(1, -1);
    if (escaped !== character) return escaped;
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

/** Made with the first number, since it loads what Node knows about languages, and then kept, since to make one is dear. */
let numbers: Intl.NumberFormat | undefined;

/** A number as people write it, such as `1,500`. One that is far too long to read stays as the language writes it. */
export function describeNumber(amount: number): string {
  numbers ??= new Intl.NumberFormat("en-US");
  return amount < 1e21 ? numbers.format(amount) : String(amount);
}

/** What was thrown, as it stands in a message, and why: `fetch` says only "fetch failed", and its `cause` has the reason. */
export function describeThrown(thrown: unknown): string {
  const said = messageIn(thrown);
  const why = messageIn(findInnermostCause(thrown));
  return said.includes(why) ? said : `${said}: ${why}`.slice(0, SHOWN_OF_ERROR);
}

/** The error itself when it names no other. */
function findInnermostCause(thrown: unknown): unknown {
  let error = thrown;
  try {
    for (let i = 0; i < CAUSES_READ; i++) {
      const cause: unknown = error instanceof Error ? error.cause : undefined;
      if (!(cause instanceof Error)) break;
      error = cause;
    }
  } catch {
    // A cause that can't be read is as good as none.
  }
  return error;
}

/** What was thrown can be anything as well, also what throws when it is read. */
function messageIn(thrown: unknown): string {
  try {
    const said: unknown = thrown instanceof Error ? thrown.message || nameAndCode(thrown) : thrown;
    if (typeof said !== "string") return describe(said);
    return withoutPasswords(said).slice(0, SHOWN_OF_ERROR);
  } catch {
    return "an error that can't be read";
  }
}

/** Node leaves the message empty when it has tried several addresses of a host, and none of them answered. */
function nameAndCode(error: Error & { readonly code?: unknown }): string {
  return typeof error.code === "string" ? `${error.name} ${error.code}` : error.name;
}
