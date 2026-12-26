import type { IncomingMessage } from "node:http";
import type { Http2ServerRequest } from "node:http2";

/** A request as Node gives it to a server, over any version of HTTP. */
export type NodeRequest = IncomingMessage | Http2ServerRequest;

/** Did the caller announce a body? It may still have to arrive. */
export function bringsBody(request: NodeRequest): boolean {
  if ("stream" in request) return !request.stream.endAfterHeaders;
  const { "transfer-encoding": encoding, "content-length": length = 0 } = request.headers;
  return encoding !== undefined || Number(length) > 0;
}

/** Such as a WebSocket. Its answer is the connection, and whoever has that was let in. */
export function isUpgrade(request: NodeRequest): boolean {
  return "upgrade" in request && request.upgrade === true;
}
