import type { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { NodeStreamEnd } from "./node-stream-end.js";
import type { SentAnswer, StreamEnd } from "./stream-end.js";
import { watchStream } from "./watched-stream.js";
import { WebStreamEnd } from "./web-stream-end.js";

/** The streams that an answer is made of, with everything that was piped into them. */
export class SentStreams {
  readonly #answer: SentAnswer;
  readonly #whenChanged: () => void;
  readonly #ends = new Map<unknown, StreamEnd>();
  readonly #stops: (() => void)[] = [];

  constructor(answer: SentAnswer, whenChanged: () => void) {
    this.#answer = answer;
    this.#whenChanged = whenChanged;
  }

  /** At least one of them is still at work, and its end will be seen. */
  get areToEnd(): boolean {
    return [...this.#ends.values()].some(({ isToCome }) => isToCome);
  }

  /** One of them may still be at work, and nobody can see that. */
  get mayGoOn(): boolean {
    return [...this.#ends.values()].some(({ isHidden }) => isHidden);
  }

  /** Whatever the app sends. Most of it is no stream. */
  watch(payload: unknown): void {
    const isResponse = Object.prototype.toString.call(payload) === "[object Response]";
    const body = isResponse ? (payload as Response).body : payload;
    if (hasMethod(body, "pipe")) this.#watchNode(body as Readable);
    else if (hasMethod(body, "getReader"))
      this.#watchWeb(body as ReadableStream, isResponse && (payload as Response).url !== "");
  }

  /** This one goes into the answer now, also when the app does that itself. */
  watchPiped(stream: Readable): void {
    watchStream(stream).wasPiped = true;
    this.#watchNode(stream);
  }

  /** Some of them live on, and would keep everything in memory that listens to them. */
  stopWatching(): void {
    for (const stop of this.#stops.splice(0)) stop();
  }

  #watchNode(stream: Readable): void {
    if (this.#ends.has(stream)) return;
    const watched = watchStream(stream);
    this.#ends.set(stream, new NodeStreamEnd(watched, this.#answer));
    const stop = watched.listen({
      whenChanged: this.#whenChanged,
      whenUnpiped: (source) => this.watchPiped(source),
    });
    this.#stops.push(stop);
  }

  #watchWeb(stream: ReadableStream, isFetched: boolean): void {
    if (this.#ends.has(stream)) return;
    const end = new WebStreamEnd(stream, { isFetched }, this.#answer, this.#whenChanged);
    this.#ends.set(stream, end);
  }
}

/** May an answer with this come piece by piece? Asked for every answer, so it only looks at what the payload has. */
export function isStream(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const given = payload as { pipe?: unknown; getReader?: unknown; [Symbol.toStringTag]?: unknown };
  if (typeof given.pipe === "function" || typeof given.getReader === "function") return true;
  return given[Symbol.toStringTag] === "Response";
}

function hasMethod(value: unknown, name: string): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Readonly<Record<string, unknown>>)[name] === "function"
  );
}
