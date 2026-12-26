import { describe, expect, it } from "vitest";
import { ClusterServer } from "./cluster-server.ts";

const SLOTS = 16_384;
/** Of "123456789", the example in the specification of Redis Cluster: 0x31C3, modulo 16,384. */
const SLOT = 12_739;
/** What finds no server. */
const fail = () => Promise.reject(new Error("nothing is sent here"));
const IOREDIS = { refreshSlotsCache: () => {}, call: fail };
const NODE_REDIS = { sendCommand: fail };

/** Our slot is on the second server, and every other one on the first. The other server has a copy of each. */
function openIoredis(options?: { readonly keyPrefix: string }) {
  const nodes = [1, 2].map((port) => ({ options: { host: "::1", port }, status: "ready" }));
  const slots = Array.from({ length: SLOTS }, (_, slot) =>
    slot === SLOT ? ["::1:2", "::1:1"] : ["::1:1", "::1:2"],
  );
  return { ...IOREDIS, nodes: () => nodes, slots, ...(options && { options }) };
}

describe("the server of a cluster with the keys of an app", () => {
  it.each([
    { what: "with its name in braces", start: "{123456789}:1:" },
    { what: "after a prefix of the client", start: "{123456789}:1:", keyPrefix: "own:" },
    { what: "after a prefix that has braces itself", start: "{x}:", keyPrefix: "{123456789}" },
  ])("is found by its slot, $what", ({ start, keyPrefix }) => {
    const client = openIoredis(keyPrefix === undefined ? undefined : { keyPrefix });
    expect(new ClusterServer(client, start).find()).toBe(client.nodes()[1]);
  });

  it("is found in a client of node-redis", () => {
    const [other, own] = [{ isReady: true }, { isReady: true }];
    const slots = Array.from({ length: SLOTS }, (_, slot) => {
      return { master: { client: slot === SLOT ? own : other } };
    });
    expect(new ClusterServer({ ...NODE_REDIS, slots }, "{123456789}:").find()).toBe(own);
  });

  it("is another one after our slot has moved, and once it has a new client after a loss", () => {
    const client = openIoredis();
    const [first, second] = client.nodes();
    const server = new ClusterServer(client, "{123456789}:");
    expect(server.find()).toBe(second);
    client.slots[SLOT] = ["::1:1"];
    expect(server.find()).toBe(first);
    Object.assign(first ?? {}, { status: "end" });
    const again = { options: { host: "::1", port: 1 }, status: "connecting" };
    client.nodes()[0] = again;
    expect(server.find()).toBe(again);
  });

  it.each([
    { what: "ioredis", client: { ...IOREDIS, nodes: () => [], slots: [] } },
    { what: "node-redis", client: { ...NODE_REDIS, slots: [] } },
  ])("isn't known before the client has asked for it: $what", ({ client }) => {
    expect(new ClusterServer(client, "{shop}:").find()).toBeUndefined();
  });
});
