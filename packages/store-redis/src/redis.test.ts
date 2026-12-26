import { LimitError } from "limitwell";
import { describe, expect, it } from "vitest";
import { type RedisOptions, redis } from "./redis.ts";
import type { RedisClient } from "./redis-connection.ts";

const client: RedisClient = async () => "";

describe("redis()", () => {
  it.each(["", "a:b", "a b", "ä", "a".repeat(65), undefined, 5])("refuses the app %j", (app) => {
    const open = () => redis(client, { app } as RedisOptions);
    expect(open).toThrow(LimitError);
    expect(open).toThrow(/part of every key.*app: "shop"/);
  });

  it.each([undefined, null, "redis://localhost", {}, { get: () => "" }])(
    "refuses %j as a client",
    (wrong) => {
      const open = () => redis(wrong as unknown as RedisClient, { app: "shop" });
      expect(open).toThrow(LimitError);
      expect(open).toThrow(/ioredis, iovalkey or node-redis/);
    },
  );

  it("refuses options that it doesn't know, and no options at all", () => {
    expect(() => redis(client, { app: "shop", prefix: "x" } as RedisOptions)).toThrow(/prefix/);
    expect(() => redis(client, undefined as unknown as RedisOptions)).toThrow(LimitError);
  });

  it("lets a request wait as long as the app says", () => {
    const deadline = { seconds: 2 };
    expect(redis(client, { app: "shop", deadline }).deadline).toBe(deadline);
  });
});
