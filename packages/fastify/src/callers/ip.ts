import { wasReset } from "@limitwell/http";
import type { FastifyRequest } from "fastify";
import { addressKey, LimitError, NoticeCode } from "limitwell";
import { listAdapters } from "../routes/scope.js";
import { findTrust } from "./every-proxy.js";

const UNREADABLE = addressKey("");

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

/**
 * Names the caller by address, from `request.ip`. Behind a proxy, `trustProxy` has to name it, or everybody
 * counts as one caller; that is reported. So is `trustProxy: true`, once for each app: callers can then choose their
 * address, unless the proxy replaces the header. If yours does, write `(request) => addressKey(request.ip)` instead.
 */
export function ip(request: WithAddress): string {
  if (request === undefined)
    throw new LimitError(
      "Write `ip` without parentheses: it is the function that names the caller",
    );
  const { socket } = request.raw;
  if (socket === null) {
    const own = readWithoutConnection(request);
    if (own !== UNREADABLE) return own;
    listAdapters(request.server)[0]?.notice({
      code: NoticeCode.CALLER_MISSING,
      message:
        "the request has no address any more, since its body was sent on to another server before, so all callers like this one count together. Register the plugin above the hook that sends it on, and write `ip` without beforeHandler",
    });
    return UNREADABLE;
  }
  const key = addressKey(request.ip);
  const trust = findTrust(request.server);
  if (trust?.isToTell) {
    const [first] = listAdapters(request.server);
    trust.isToTell = first === undefined;
    first?.notice({
      code: NoticeCode.FRAMEWORK_TRUSTS_EVERY_PROXY,
      message:
        'trustProxy is true, so visitors can make up their address and get around your limits, unless your proxy replaces X-Forwarded-For. Name the address of your proxy: fastify({ trustProxy: "10.0.0.5" })',
    });
  }
  const distrust =
    request.headers["x-forwarded-for"] === undefined ? undefined : readDistrust(request);
  if (distrust === undefined && key !== UNREADABLE) return key;
  // A connection that has closed has no address any more, and says nothing about the settings.
  if (socket.destroyed || wasReset(socket)) return key;
  const [first] = listAdapters(request.server);
  if (distrust !== undefined)
    first?.notice({
      code: NoticeCode.PROXY_NOT_TRUSTED,
      message: `requests carry X-Forwarded-For, but ${distrust}, so everybody behind the proxy counts as one caller. Name its address: fastify({ trustProxy: "10.0.0.1" }). With true, callers could choose their own`,
    });
  if (key === UNREADABLE)
    first?.notice({
      code: NoticeCode.CALLER_MISSING,
      message: `the address "${String(request.ip).slice(0, 60)}" can't be read, so all callers like this one count together. Look at what trustProxy says`,
    });
  return key;
}

/** Fastify has no address then, and throws where it trusts a proxy. An app may name one by itself. */
function readWithoutConnection(request: WithAddress): string {
  try {
    return addressKey(request.ip);
  } catch {
    return UNREADABLE;
  }
}

/** Why the address of the caller isn't taken from the header. Fastify gives the addresses that it trusts, and one more. */
function readDistrust({ ips }: WithAddress): string | undefined {
  if (ips === undefined) return "trustProxy is off";
  if (ips.length === 1)
    return "trustProxy doesn't name the address that they come from (Fastify ignores a number there)";
  return undefined;
}
