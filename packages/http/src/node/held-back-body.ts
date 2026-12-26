import type { NodeRequest } from "./request.js";
import { wrapMethod } from "./wrap-method.js";

type Push = (chunk: Buffer | null) => boolean;

/** So many small pieces are made one, since each takes more memory than the bytes in it. */
const PIECES_AT_ONCE = 1024;

/**
 * Is the reader of this body waiting for bytes that haven't arrived? Not while nobody reads it, or while its reader has
 * some left to work on.
 */
export function isWaitedFor({ readableFlowing, readableLength, complete }: NodeRequest): boolean {
  return readableFlowing !== null && readableLength === 0 && !complete;
}

/**
 * Keeps everything that arrives of a body from now on from whoever reads it, its end too. Node hands each piece to
 * `push` of the request, over every version of HTTP.
 */
export class HeldBackBody {
  readonly #request: { push: Push };
  readonly #push: Push;
  readonly #mostBytes: number;
  readonly #whenReady: () => void;
  #pieces: Buffer[] = [];
  #size = 0;
  #hasEnded = false;
  #isOpen = false;
  #isDropped = false;

  /** Calls `whenReady` when all of it has arrived, or as much as may be kept in memory, and perhaps again after that. */
  constructor(request: NodeRequest, mostBytes: number, whenReady: () => void) {
    this.#request = request;
    this.#push = request.push;
    this.#mostBytes = mostBytes;
    this.#whenReady = whenReady;
    this.#request.push = wrapMethod(this.#request.push, () => (piece) => this.#take(piece));
  }

  /** Does its reader get nothing now? */
  get isClosed(): boolean {
    return !this.#isOpen;
  }

  /** Its reader gets all of it now, and the rest as it arrives. */
  handOn(): void {
    this.#isOpen = true;
    for (const piece of this.#pieces) this.#give(piece);
    this.#pieces = [];
    if (this.#hasEnded) this.#give(null);
  }

  /** Its reader never gets any more. What still arrives is read all the same, or the connection would stand still. */
  drop(): void {
    this.#isDropped = true;
    this.#pieces = [];
    // Without a byte in it, this only asks for more.
    if (!this.#hasEnded) this.#give(Buffer.alloc(0));
  }

  #take(piece: Buffer | null): boolean {
    if (this.#isOpen) return this.#give(piece);
    if (this.#isDropped) return true;
    if (piece === null) this.#hasEnded = true;
    else this.#keep(piece);
    const isReady = this.#hasEnded || this.#size >= this.#mostBytes;
    if (isReady) this.#whenReady();
    return !isReady;
  }

  #keep(piece: Buffer): void {
    this.#size += piece.length;
    this.#pieces.push(piece);
    if (this.#pieces.length >= PIECES_AT_ONCE) this.#pieces = [Buffer.concat(this.#pieces)];
  }

  #give(piece: Buffer | null): boolean {
    return this.#push.call(this.#request, piece);
  }
}
