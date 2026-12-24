/** An address as numbers, whatever way it was written: four of a byte each, or eight of two bytes each. */
export type IpAddress =
  | { readonly version: 4; readonly bytes: readonly number[] }
  | { readonly version: 6; readonly groups: readonly number[] };

/** The longest way to write an address, with brackets, a zone and a port, is far below this. */
const LONGEST_TEXT = 200;
const GROUPS = 8;

/** Reads an address in any spelling, also with a port, brackets or a zone. An IPv4 address inside IPv6 is IPv4. */
export function readIpAddress(text: string): IpAddress | undefined {
  if (text.length > LONGEST_TEXT) return undefined;
  const address = withoutPort(text.trim()).replace(/%.*$/, "");
  const bytes = readV4(address);
  if (bytes !== undefined) return { version: 4, bytes };
  const groups = readV6(address);
  if (groups === undefined) return undefined;
  const inside = findV4Inside(groups);
  return inside === undefined ? { version: 6, groups } : { version: 4, bytes: inside };
}

/** `[2001:db8::1]:443` and `203.0.113.7:443`. */
function withoutPort(text: string): string {
  return /^\[([^\]]+)\](?::\d+)?$/.exec(text)?.[1] ?? /^([\d.]+):\d+$/.exec(text)?.[1] ?? text;
}

function readV4(text: string): readonly number[] | undefined {
  const parts = text.split(".");
  // Some read a number that begins with 0 as octal, so it is no address, as for Node.
  const isByte = (part: string) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255;
  const isAddress = parts.length === 4 && parts.every(isByte);
  return isAddress ? parts.map(Number) : undefined;
}

function readV6(text: string): readonly number[] | undefined {
  const [head = "", tail, ...more] = text.split("::");
  if (more.length > 0) return undefined;
  const before = readGroups(head, { isEnd: tail === undefined });
  const after = readGroups(tail ?? "", { isEnd: true });
  if (before === undefined || after === undefined) return undefined;
  const missing = GROUPS - before.length - after.length;
  // `::` stands for at least one group.
  if (tail === undefined ? missing !== 0 : missing < 1) return undefined;
  return [...before, ...Array<number>(missing).fill(0), ...after];
}

/** The groups on one side of `::`. At the end of an address may stand an IPv4 address, which takes two. */
function readGroups(text: string, { isEnd }: { isEnd: boolean }): readonly number[] | undefined {
  if (text === "") return [];
  const groups: number[] = [];
  const parts = text.split(":");
  for (const [at, part] of parts.entries()) {
    const bytes = isEnd && at === parts.length - 1 ? readV4(part) : undefined;
    if (bytes !== undefined) {
      const [a = 0, b = 0, c = 0, d = 0] = bytes;
      groups.push(a * 256 + b, c * 256 + d);
    } else if (/^[0-9a-f]{1,4}$/i.test(part)) groups.push(Number.parseInt(part, 16));
    else return undefined;
  }
  return groups;
}

/** `::ffff:203.0.113.7`, as Node names an IPv4 caller on an IPv6 socket, and `64:ff9b::203.0.113.7`, from a NAT64. */
function findV4Inside(groups: readonly number[]): readonly number[] | undefined {
  const network = groups.slice(0, 6).join(":");
  if (network !== "0:0:0:0:0:65535" && network !== `${0x64}:${0xff9b}:0:0:0:0`) return undefined;
  return groups.slice(6).flatMap((group) => [group >> 8, group & 255]);
}
