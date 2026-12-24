import { isIP } from "node:net";
import { expect, it } from "vitest";
import { createRandom } from "../stores/suite/random.js";
import { addressKey } from "./address-key.js";

it.each([
  [
    "1.2.3.4",
    [
      "1.2.3.4:5060",
      " 1.2.3.4 ",
      "::ffff:1.2.3.4",
      "::ffff:102:304",
      "[::ffff:1.2.3.4]:80",
      "64:ff9b::1.2.3.4",
      "0:0:0:0:0:ffff:102:304",
    ],
  ],
  [
    "2001:db8::1",
    [
      "2001:DB8::1",
      "2001:0db8:0000:0000:0000:0000:0000:0001",
      "2001:db8::1%eth0",
      "[2001:db8::1]:443",
      "[2001:db8::1]",
      "2001:db8:0:0:1::",
      "2001:db8::ffff:ffff:ffff:ffff",
    ],
  ],
  ["::1", ["0:0:0:0:0:0:0:1"]],
])("counts every spelling of %s as one caller", (address, spellings) => {
  expect(addressKey(address)).toMatch(/^ip:[\d.]+$|^ip:[\da-f:]+\/64$/);
  for (const spelling of spellings)
    expect(addressKey(spelling), spelling).toBe(addressKey(address));
});

it("tells other addresses and other networks apart, private ones too", () => {
  const all = [
    "1.2.3.4",
    "5.6.7.8",
    "10.0.0.1",
    "10.0.0.2",
    "192.168.1.1",
    "127.0.0.1",
    "2001:db8::1",
    "2001:db8:0:1::1",
    "fe80::1",
    "::1",
    "2002:102:304::1",
    // Apart only by where one part ends and the next begins.
    "1.11.1.1",
    "11.1.1.1",
    "2001:db8:1:11::1",
    "2001:db8:11:1::1",
    // The largest byte, and the smallest gap.
    "1.2.3.255",
    "1:2:3:4:5:6:7::",
  ];
  const keys = all.map((address) => addressKey(address));
  expect(new Set(keys).size).toBe(all.length);
  expect(keys).not.toContain("ip:unreadable");
});

it.each([
  [48, "2001:db8:1:ffff::1", true],
  [48, "2001:db8:2::1", false],
  [56, "2001:db8:1:00ff::1", true],
  [56, "2001:db8:1:0100::1", false],
  [128, "2001:db8:1::2", false],
])("counts by the first %i bits: %s beside 2001:db8:1::1", (ipv6Prefix, address, isSame) => {
  expect(addressKey(address, { ipv6Prefix }) === addressKey("2001:db8:1::1", { ipv6Prefix })).toBe(
    isSame,
  );
});

it.each([0, -1, 129, 300, 64.5, Number.NaN, "64", null])(
  "throws for a number of bits that no IPv6 address has, for every address: %s",
  (ipv6Prefix) => {
    for (const address of ["2001:db8:1::1", "203.0.113.7", "unknown"])
      expect(() => addressKey(address, { ipv6Prefix: ipv6Prefix as number })).toThrow(
        "Write a whole number from 1 to 128",
      );
  },
);

it("counts by the first 64 bits when the options don't say how many", () => {
  const inSameNetwork = addressKey("2001:db8:1:1::5");
  for (const options of [{}, { ipv6Prefix: undefined }])
    expect(addressKey("2001:db8:1:1::1", options)).toBe(inSameNetwork);
});

it("throws for an option that it doesn't know", () => {
  const options = { ipv6prefix: 48 } as object;
  expect(() => addressKey("2001:db8:1::1", options)).toThrow(
    'addressKey() has no option "ipv6prefix". It has ipv6Prefix',
  );
});

const UNREADABLE: readonly (readonly [what: string, given: unknown])[] = [
  ["an empty text", ""],
  ["a very long text", "a".repeat(1_000_000)],
  ["a very long number", "1".repeat(200)],
  ["undefined", undefined],
  ["a number", 7],
  ["null", null],
  ["a word", "unknown"],
  ["three bytes", "1.2.3"],
  ["a byte of 256", "1.2.3.256"],
  ["a byte that some read as octal", "01.2.3.4"],
  ["five bytes", "1.2.3.4.5"],
  ["three groups", "1:2:3"],
  ["two gaps", "1::2::3"],
  ["a group of five digits", "12345::1"],
  ["nine groups", "1:2:3:4:5:6:7:8:9"],
  ["eight groups and a gap", "1:2:3:4:5:6:7::8"],
  ["three bytes behind a gap", "::1.2.3"],
];
it.each(UNREADABLE)(
  "gives one shared caller for what is no address, and never throws: %s",
  (_, text) => {
    expect(addressKey(text as string)).toBe("ip:unreadable");
  },
);

it("takes for an address what Node takes for one", () => {
  const pieces = [
    "::",
    ":",
    ".",
    "0",
    "1",
    "01",
    "255",
    "256",
    "ffff",
    "g",
    "1.2.3.4",
    "2001:db8",
    "64:ff9b",
    "%",
    " ",
  ];
  let addresses = 0;
  const random = createRandom(7);
  for (let i = 0; i < 30_000; i++) {
    const text = Array.from({ length: 1 + random(9) }, () => pieces[random(pieces.length)]).join(
      "",
    );
    // Spaces around it, a port and a zone are read here and not by Node.
    if (/^\s|\s$|%|^[\d.]+:\d+$/.test(text)) continue;
    const isAddress = isIP(text) !== 0;
    if (isAddress) addresses++;
    expect(addressKey(text) !== "ip:unreadable", JSON.stringify(text)).toBe(isAddress);
  }
  expect(addresses).toBeGreaterThan(100);
});
