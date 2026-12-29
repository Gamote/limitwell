import type { AddressSource, ProxySetting } from "@limitwell/http";
import type { NextRequest } from "next/server.js";

const setting: ProxySetting = {
  name: "the last address in X-Forwarded-For",
  hopwalk: "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/nextjs.md",
};

/** Next.js shows no connection. The last address is the one that the proxy in front added, or Next.js itself without one. */
export function readAddress({ headers }: NextRequest): string | undefined {
  return headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
}

export function readAddressSource(request: NextRequest): AddressSource {
  const { headers } = request;
  return {
    app: setting,
    headers: {
      "x-forwarded-for": headers.get("x-forwarded-for") ?? undefined,
      "cf-connecting-ip": headers.get("cf-connecting-ip") ?? undefined,
    },
    text: String(readAddress(request)),
    trustsEverybody: false,
    isClosed: false,
    setting,
  };
}
