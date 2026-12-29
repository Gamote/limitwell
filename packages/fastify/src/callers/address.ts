import { type AddressSource, BODY_SENT_ON, type ProxySetting, wasReset } from "@limitwell/http";
import type { FastifyRequest } from "fastify";
import { findTrust } from "./every-proxy.js";

const setting: ProxySetting = {
  name: "trustProxy",
  example: 'fastify({ trustProxy: "10.0.0.5" })',
  hopwalk: "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/fastify.md",
};

/** What is read of a request, whose other types differ over HTTP/2. */
interface WithAddress extends Pick<FastifyRequest, "ip" | "ips" | "headers" | "server"> {
  readonly raw: {
    readonly socket: {
      readonly destroyed: boolean;
      readonly remoteAddress?: string | undefined;
      readonly localAddress?: string | undefined;
    } | null;
  };
}

/** Without a connection Fastify has none, and throws where it trusts a proxy. An app may name one by itself. */
export function readAddress(request: WithAddress): string | undefined {
  try {
    return request.ip;
  } catch {
    return undefined;
  }
}

export function readAddressSource(request: WithAddress): AddressSource {
  const { headers, server } = request;
  const { socket } = request.raw;
  const trust = findTrust(server);
  const isForwarded = headers["x-forwarded-for"] !== undefined;
  return {
    app: trust ?? server,
    headers,
    text: String(readAddress(request)),
    trustsEverybody: trust?.isEverybody === true,
    distrust: isForwarded && socket !== null ? readDistrust(request) : undefined,
    isClosed: socket !== null && (socket.destroyed || wasReset(socket)),
    whyDetached: socket === null ? BODY_SENT_ON : undefined,
    setting,
  };
}

/** Fastify gives the addresses that it trusts, and one more. */
function readDistrust({ ips }: WithAddress): string | undefined {
  if (ips === undefined) return "trustProxy is off";
  if (ips.length === 1)
    return "trustProxy doesn't name the address that they come from, which is request.socket.remoteAddress (Fastify ignores a number there)";
  return undefined;
}
