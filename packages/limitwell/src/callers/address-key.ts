import { LimitError } from "../limits/limit-error.js";
import { checkOptions } from "../limits/own-options.js";
import { ignoreRejection } from "../platform/promises.js";
import { describe } from "../reports/describe.js";
import { readIpAddress } from "./ip-address.js";

/** How much of an address names a caller. */
export interface AddressKeyOptions {
  /** How many bits of an IPv6 address count, from 1 to 128. Default: 64. */
  ipv6Prefix?: number | undefined;
}

const OPTIONS = ["ipv6Prefix"];
const ONE_NETWORK = 64;
const BITS = 128;
const BITS_IN_A_GROUP = 16;

/**
 * Turns an address into a caller, such as `ip:203.0.113.7`. IPv4 also when it is written inside IPv6 or with a port. IPv6
 * by its network, because one caller has very many addresses there.
 *
 * A /64 never holds two homes, but a home can have 256 of them or more. Where that matters, such as at a login, count
 * by the /56 with `ipv6Prefix: 56`. With `ip:` in front, a user who is called like an address is somebody else. For
 * `reset` and `inspect` of a caller by address: `reset({ signIns: addressKey("203.0.113.7") })`.
 *
 * Text that is no address gives one shared caller, so nobody gets past by sending nonsense. No address makes it throw.
 */
export function addressKey(address: string | undefined, options?: AddressKeyOptions): string {
  const bits = options === undefined ? ONE_NETWORK : readPrefix(options);
  const ip = typeof address === "string" ? readIpAddress(address) : undefined;
  if (ip === undefined) {
    ignoreRejection(address);
    return "ip:unreadable";
  }
  if (ip.version === 4) return `ip:${ip.bytes.join(".")}`;
  const network = ip.groups.map((group, at) => keepBits(group, bits - at * BITS_IN_A_GROUP));
  return `ip:${network.map((group) => group.toString(16)).join(":")}/${bits}`;
}

function readPrefix(options: AddressKeyOptions): number {
  const { ipv6Prefix = ONE_NETWORK } = checkOptions(options, OPTIONS, "addressKey()");
  if (typeof ipv6Prefix === "number" && Number.isInteger(ipv6Prefix))
    if (ipv6Prefix >= 1 && ipv6Prefix <= BITS) return ipv6Prefix;
  throw new LimitError(
    `ipv6Prefix is ${describe(ipv6Prefix)}. Write a whole number from 1 to ${BITS}`,
  );
}

function keepBits(group: number, bits: number): number {
  const kept = Math.min(BITS_IN_A_GROUP, Math.max(0, bits));
  return group & (0xffff << (BITS_IN_A_GROUP - kept)) & 0xffff;
}
