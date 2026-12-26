import type { ServerHttp2Stream } from "node:http2";
import type { Socket } from "node:net";
import type { NodeRequest } from "./request.js";

/** Who wants to know when a connection closes that requests come over one after the other. */
const whoWaits = new WeakMap<Socket, Set<() => void>>();

/** Has the connection of a request closed? Over HTTP/2 each request has one of its own. */
export function hasClosed(request: NodeRequest, socket: Socket): boolean {
  if (!("stream" in request)) return socket.destroyed;
  const { destroyed, aborted, closed } = request.stream;
  return destroyed || aborted || closed;
}

/**
 * Tells when the connection of a request has closed, perhaps twice, and at once when it is closed already. Answers with a
 * function to call when the request is over.
 */
export function whenClosed(request: NodeRequest, socket: Socket, tell: () => void): () => void {
  if (!socket.destroyed)
    return "stream" in request
      ? listenToStream(request.stream, tell)
      : listenToConnection(socket, tell);
  tell();
  return () => undefined;
}

/**
 * Node 22 tells only the first of several requests on a connection that it has closed, and none of those behind it. All
 * that wait share one listener, since Node warns of more than ten. A connection where none waits has none: V8 learns from
 * what stays at idle connections, and may then keep every request in memory for longer.
 */
function listenToConnection(socket: Socket, tell: () => void): () => void {
  const waiting = whoWaits.get(socket) ?? new Set();
  whoWaits.set(socket, waiting);
  if (waiting.size === 0) socket.on("close", tellAll);
  waiting.add(tell);
  return () => {
    waiting.delete(tell);
    if (waiting.size === 0) socket.off("close", tellAll);
  };
}

function tellAll(this: Socket): void {
  for (const tell of whoWaits.get(this) ?? []) tell();
}

/** Over HTTP/2 each request has a stream of its own, which stays in memory for longer than the request. */
function listenToStream(stream: ServerHttp2Stream, tell: () => void): () => void {
  stream.once("close", tell);
  // A body that broke off ends like a whole one, often before `close`, and never before this.
  stream.once("aborted", tell);
  // Before Node 26, a stream that its caller resets without an error, just as the answer goes out, never emits `close`.
  // Node only reads it to its end then.
  stream.once("end", () => {
    if (stream.closed) tell();
  });
  // The only one that never comes when the request was answered, and it would keep all of the request with the stream.
  return () => stream.off("aborted", tell);
}

/**
 * The caller has reset this connection. The system knows, and Node will only tell later. Where a Unix socket is used,
 * neither side has an address.
 */
export function wasReset({
  remoteAddress,
  localAddress,
}: {
  readonly remoteAddress?: string | undefined;
  readonly localAddress?: string | undefined;
}): boolean {
  return remoteAddress === undefined && localAddress !== undefined;
}

/**
 * The bytes of a connection, in both directions. Over HTTP/2 those of all its requests, since Node doesn't tell them
 * apart. Whoever asks needs one of their own, since each answer says what moved after the one before.
 */
export class Traffic {
  readonly #socket: Socket;
  #moved: number;

  constructor(socket: Socket) {
    this.#socket = socket;
    this.#moved = this.#count();
  }

  /** Since the last time that somebody asked. */
  hasMoved(): boolean {
    const before = this.#moved;
    this.#moved = this.#count();
    return this.#moved > before;
  }

  /** What was written and still waits hasn't moved: nobody takes it. */
  #count(): number {
    const { bytesRead = 0, bytesWritten = 0, writableLength = 0 } = this.#socket;
    return bytesRead + bytesWritten - writableLength;
  }
}
