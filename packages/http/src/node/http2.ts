import type { ServerResponse } from "node:http";
import type { NodeRequest } from "./request.js";
import { wrapMethod } from "./wrap-method.js";

const LOOK_FOR_RESET_EVERY_MS = 30_000;
/** `NGHTTP2_STREAM_STATE_IDLE`, which a stream that has begun shows once both sides are through with it. */
const FORGOTTEN = 1;

/**
 * Node says that an answer went out, or that a caller has reset the request without an error in the middle of it, only
 * when it is through with the body as well. The rest of that may never come. This tells it in such a case. Answers with a
 * function that stops it.
 */
export function tellAnsweredBeforeBody(
  request: NodeRequest,
  response: ServerResponse,
  { onChange, tell }: { onChange: (listener: () => void) => void; tell: () => void },
): () => void {
  if (!("stream" in request)) return () => undefined;
  const { stream, method } = request;
  // Most requests bring no body, or one that was read before their handler ran. Node tells the end of those by itself.
  if (stream.endAfterHeaders || stream.readableEnded) return () => undefined;
  const isHead = method === "HEAD";
  let timer: NodeJS.Timeout | undefined;
  let isWaiting = true;
  const isStuck = () =>
    // Without an answer, it is the caller who has left. And a request that was destroyed never says that it was read.
    response.writableEnded &&
    !stream.readableEnded &&
    // Node closes a stream by itself whose body nobody has touched, but not after a HEAD that still has one to come.
    ((isHead && !stream.state.remoteClose) || stream.readableFlowing !== null);
  const look = () => {
    if (isStuck()) tell();
  };
  const lookForReset = () => {
    if (!isWaiting || timer !== undefined || !isStuck()) return;
    timer = setInterval(() => {
      // Not `closed`: an app may close the stream to end the upload, and its answer still goes out then.
      const isForgotten = stream.state.state === FORGOTTEN;
      if (isForgotten || stream.destroyed) clearInterval(timer);
      if (isForgotten) tell();
    }, LOOK_FOR_RESET_EVERY_MS).unref();
  };
  // Of an answer to a HEAD, `finish` tells when the request arrives.
  onChange(isHead ? () => setImmediate(look) : lookForReset);
  stream.once("finish", look);
  return () => {
    isWaiting = false;
    clearInterval(timer);
    stream.off("finish", look);
  };
}

/** Node forgets the status that an app writes by itself for a caller who has left. `isFirst` says whether it counts. */
export function keepStatusForNobody(response: ServerResponse, isFirst: () => boolean): void {
  response.writeHead = wrapMethod(response.writeHead, (writeHead) => (status, ...more) => {
    // The first status stands, as for a caller who stays. One that no answer can have is left to Node.
    if (status >= 200 && status < 600 && isFirst()) response.statusCode = status;
    return Reflect.apply(writeHead, response, [status, ...more]);
  });
}
