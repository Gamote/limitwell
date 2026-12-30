import * as express from "@limitwell/express";
import * as fastify from "@limitwell/fastify";
import * as hono from "@limitwell/hono";
import * as prometheus from "@limitwell/metrics-prometheus";
import * as nestjs from "@limitwell/nestjs";
import * as nextjs from "@limitwell/nextjs";
import * as postgres from "@limitwell/store-postgres";
import * as redis from "@limitwell/store-redis";
import * as limitwell from "limitwell";
import * as forFrameworks from "limitwell/adapter";
import * as forStores from "limitwell/store";
import { expect, it } from "vitest";

it.each([
  {
    name: "limitwell",
    exported: limitwell,
    names: [
      "Burst",
      "Every",
      "LimitError",
      "LimitKind",
      "NoConnection",
      "NoticeCode",
      "Outcome",
      "OverLimit",
      "Override",
      "Reason",
      "StoreDown",
      "StoreDownError",
      "addressKey",
      "concurrency",
      "defineLimits",
      "everyone",
      "failures",
      "memory",
      "parseRate",
      "quota",
      "rate",
      "skip",
    ],
  },
  { name: "limitwell/adapter", exported: forFrameworks, names: ["adapterOf"] },
  {
    name: "limitwell/store",
    exported: forStores,
    names: [
      "NEVER",
      "NoConnection",
      "REMEMBER_CALLS_MS",
      "defineStore",
      "describe",
      "describeThrown",
      "readOptions",
    ],
  },
  { name: "@limitwell/express", exported: express, names: ["HeaderStyle", "expressLimiter"] },
  {
    name: "@limitwell/fastify",
    exported: fastify,
    names: ["HeaderStyle", "beforeHandler", "fastifyLimiter"],
  },
  { name: "@limitwell/hono", exported: hono, names: ["HeaderStyle", "honoLimiter"] },
  { name: "@limitwell/metrics-prometheus", exported: prometheus, names: ["prometheus"] },
  {
    name: "@limitwell/nestjs",
    exported: nestjs,
    names: ["HeaderStyle", "beforeHandler", "nestLimiter"],
  },
  { name: "@limitwell/nextjs", exported: nextjs, names: ["HeaderStyle", "nextLimiter"] },
  { name: "@limitwell/store-postgres", exported: postgres, names: ["postgres"] },
  { name: "@limitwell/store-redis", exported: redis, names: ["redis"] },
])("exports only what is meant to be public: $name", ({ exported, names }) => {
  expect(Object.keys(exported).sort()).toEqual(names);
});
