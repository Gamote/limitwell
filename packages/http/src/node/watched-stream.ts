import { Duplex, type Readable, Transform } from "node:stream";

/** An answer that a stream goes into. */
interface Listener {
  whenChanged(): void;
  /** Something that was piped into the stream isn't any more. */
  whenUnpiped(source: Readable): void;
}

const watched = new WeakMap<Readable, WatchedStream>();

/** Several answers can share a stream, such as the pictures of a camera, which lives longer than any of them. */
export function watchStream(stream: Readable): WatchedStream {
  const known = watched.get(stream) ?? new WatchedStream(stream);
  watched.set(stream, known);
  return known;
}

/**
 * What has happened to a stream since somebody watches it. `finished` of Node isn't used, since it would also catch the
 * errors of a stream that nobody else listens to yet.
 */
export class WatchedStream {
  readonly stream: Readable;
  /** Everything in it was read. */
  hasEnded: boolean;
  hasClosed: boolean;
  /** It was piped into something, and from then on moves only as far as that takes it. */
  wasPiped = false;
  /** Something was piped into it. */
  hadSource = false;
  readonly #listeners = new Set<Listener>();

  constructor(stream: Readable) {
    this.stream = stream;
    this.hasEnded = stream.readableEnded === true && !stream.destroyed;
    this.hasClosed = stream.closed === true;
    stream.once("end", () => {
      // One that was broken off can say so too, while its source is still at work.
      this.hasEnded = !stream.destroyed;
      this.#tell();
    });
    // Others hear it in the same turn, and only then a source is let go, or whoever writes into the stream ends it.
    stream.once("close", () =>
      setImmediate(() => {
        this.hasClosed = true;
        this.#tell();
      }),
    );
    // It was read into something that takes no more, perhaps for ever.
    stream.on("pause", () => this.#tell());
    stream.once("finish", () => this.#tell());
    stream.on("unpipe", (source: Readable) => {
      this.hadSource = true;
      for (const listener of [...this.#listeners]) listener.whenUnpiped(source);
    });
  }

  /** While it is open: could something be at work for it? Not before anybody asks it for something, as a rule. */
  get mayBeAtWork(): boolean {
    const { stream } = this;
    if (stream instanceof Transform) return !stream.writableFinished;
    if (stream instanceof Duplex) return true;
    return stream.readableFlowing !== null || stream.readableLength > 0 || stream.readableDidRead;
  }

  /** Answers with a function that stops it. */
  listen(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #tell(): void {
    for (const listener of [...this.#listeners]) listener.whenChanged();
  }
}
