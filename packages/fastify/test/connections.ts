import type { Server, Socket } from "node:net";

/** When nothing arrives for so long, its reader has stopped, as with a large body that nobody takes. */
const STOPPED_MS = 100;
/** A wait has at least so many turns before it is over. */
const TURNS = 1000;

/** Both ends of every open connection, by the port of the caller. */
const callers = new Set<Socket>();
const servers = new Map<number | undefined, Socket>();
/** How much those had read who then stopped. */
const stopped = new WeakMap<Socket, number>();

/**
 * Answers with a function to ask at each turn of a wait: has it lasted so long? A computer may stand still for seconds, and
 * nothing can come about meanwhile, so one turn counts only for a small part of the time, however long it took.
 */
export function waitAtMost(ms: number): () => boolean {
  const most = ms / TURNS;
  let last = readClock();
  let waited = 0;
  return () => {
    const now = readClock();
    waited += Math.min(now - last, most);
    last = now;
    return waited >= ms;
  };
}

/** Real time, also while a test moves the clock by hand. */
function readClock(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

export function watchCaller(socket: Socket): Socket {
  callers.add(socket);
  socket.once("close", () => callers.delete(socket));
  return socket;
}

/** One that never read its answer to the end doesn't notice that the app has closed the connection. */
export function closeCallers(): void {
  for (const caller of callers) caller.destroy();
  callers.clear();
}

export function watchServer(server: Server): void {
  server.on("connection", (socket) => {
    const port = socket.remotePort;
    servers.set(port, socket);
    socket.once("close", () => {
      if (servers.get(port) === socket) servers.delete(port);
    });
  });
}

/** Waits for bytes that one side has sent and the other hasn't got. Answers whether any came. */
export async function moreArrives(): Promise<boolean> {
  const before = countArrived();
  const isOver = waitAtMost(STOPPED_MS);
  while (isOpening() || findWaitedFor().length > 0) {
    if (countArrived() !== before) return true;
    if (isOver()) {
      for (const reader of findWaitedFor()) stopped.set(reader, reader.bytesRead);
      return false;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return countArrived() !== before;
}

/** Is there a caller whom the app hasn't met yet? */
function isOpening(): boolean {
  return [...callers].some((caller) => !caller.destroyed && !servers.has(caller.localPort));
}

/** Those who haven't got all that was sent to them. */
function findWaitedFor(): readonly Socket[] {
  return [...callers].flatMap((caller) => {
    const server = servers.get(caller.localPort);
    if (server === undefined) return [];
    return [...listBehind(caller, server), ...listBehind(server, caller)];
  });
}

function listBehind(writer: Socket, reader: Socket): readonly Socket[] {
  const { bytesRead } = reader;
  const isBehind = bytesRead !== writer.bytesWritten && stopped.get(reader) !== bytesRead;
  return isBehind ? [reader] : [];
}

function countArrived(): number {
  const ends = [...callers, ...servers.values()];
  return ends.reduce((sum, { bytesRead }) => sum + bytesRead, servers.size);
}
