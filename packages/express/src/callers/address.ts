import { type AddressSource, wasReset } from "@limitwell/http";
import type { Request } from "express";

/** Express throws when a request has no connection any more. An app may name an address by itself. */
export function readAddress(request: Request): string | undefined {
  try {
    return request.ip;
  } catch {
    return undefined;
  }
}

export function readAddressSource(request: Request): AddressSource {
  const { app, headers } = request;
  const socket: Request["socket"] | null = request.socket;
  const isForwarded = headers["x-forwarded-for"] !== undefined;
  return {
    app,
    headers,
    text: String(readAddress(request)),
    trustsEverybody: app.get("trust proxy") === true,
    distrust: isForwarded && socket !== null ? readDistrust(request) : undefined,
    isClosed: socket !== null && (socket.destroyed || wasReset(socket)),
    isDetached: socket === null,
  };
}

/** Express lists the addresses that the proxies in front of it have named, and none when it trusts no proxy. */
function readDistrust({ app, ips }: Request): string | undefined {
  if (ips.length > 0) return undefined;
  return app.get("trust proxy") === false
    ? "trust proxy is off"
    : "trust proxy doesn't name the address that they come from";
}
