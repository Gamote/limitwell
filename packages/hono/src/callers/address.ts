import type { AddressSource, ProxySetting } from "@limitwell/http";
import type { Context } from "hono";

/** What each server tells an app about a connection. */
interface Bindings {
  /** Of Node. */
  readonly incoming?: { readonly socket?: { readonly remoteAddress?: string } };
  /** Of Deno. */
  readonly remoteAddr?: { readonly hostname?: string };
  /** Of Bun. */
  requestIP?(request: Request): { readonly address: string } | null;
}

const setting: ProxySetting = {
  name: "getConnInfo",
  hopwalk: "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/hono.md",
};

/** Hono has a `getConnInfo` for each server, and an app imports the right one. This finds the same without an import. */
export function readAddress({ env, req }: Context): string | undefined {
  const given = env as (Bindings & { readonly server?: Bindings }) | undefined;
  const { incoming, remoteAddr, requestIP } = given ?? {};
  if (incoming !== undefined) return incoming.socket?.remoteAddress;
  if (remoteAddr !== undefined) return remoteAddr.hostname;
  // An app that gives Hono more than the server of Bun names it `server`.
  const server = requestIP === undefined ? given?.server : given;
  return server?.requestIP?.(req.raw)?.address;
}

export function readAddressSource(c: Context): AddressSource {
  const address = readAddress(c);
  const { req } = c;
  return {
    app: setting,
    headers: {
      "x-forwarded-for": req.header("x-forwarded-for"),
      "cf-connecting-ip": req.header("cf-connecting-ip"),
    },
    text: String(address),
    trustsEverybody: false,
    distrust: "getConnInfo gives the address of whoever is connected",
    isClosed: address === undefined && req.raw.signal?.aborted,
    setting,
  };
}
