import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exactRate,
  failuresAtPace,
  longQuota,
  openWork,
} from "../../limitwell/src/stores/suite/limits.ts";
import { HOUR_MS } from "../../limitwell/src/stores/suite/time.ts";
import { redis } from "../src/index.ts";
import { hasPlaces } from "../src/scripts/limits.ts";
import { newApp } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";

describe.each(programs)("a call that was given up before $name knew its script", (program) => {
  let server: RedisServer;
  let client: Redis;
  beforeAll(async () => {
    server = await startServer(program);
    client = new Redis(server.socket);
  });
  afterAll(async () => {
    client.disconnect();
    await server.close();
  });

  const limit = failuresAtPace(3, HOUR_MS);
  const never = { signal: new AbortController().signal };

  /** A store whose answers that a script is unknown are held back until the test lets them go. */
  const openStore = () => {
    const answers = Promise.withResolvers<void>();
    let isHeld = false;
    const store = redis(
      async ([name = "", ...values]) => {
        try {
          return await client.call(name, ...values);
        } catch (error) {
          if (isHeld) await answers.promise;
          throw error;
        }
      },
      { app: newApp() },
    );
    const forgetScripts = async () => {
      await client.script("FLUSH");
      isHeld = true;
    };
    return { store, forgetScripts, letGo: answers.resolve };
  };
  const work = (number: number) => {
    return { process: "p", number, limits: [limit], placeLastsMs: 30_000 };
  };

  it("takes no place after the end of its work: a check", async () => {
    const { store, forgetScripts, letGo } = openStore();
    await store.check(work(1), never);
    await store.inspect([limit], never);
    await forgetScripts();
    const giveUp = new AbortController();
    const check = store.check(work(2), giveUp).catch(() => "given up");
    giveUp.abort();
    const parts = [{ limit, mark: "", cost: 0 }];
    await store.finish({ process: "p", number: 3, check: 2, parts }, never);
    letGo();
    expect(await check).toBe("given up");
    expect((await store.inspect([limit], never))[0]?.left).toBe(2);
  });

  it.each([
    { what: "open work", limits: [openWork(3)] },
    { what: "open work and a rate", limits: [openWork(3), exactRate(3, HOUR_MS)] },
    { what: "open work and a quota", limits: [openWork(3), longQuota(3)] },
    { what: "an attempt", limits: [limit] },
  ])("arrives before the end that follows in the same moment: $what", async ({ limits }) => {
    const { store } = openStore();
    const check = store.check({ ...work(1), limits }, never);
    const parts = limits
      .filter(({ kind }) => hasPlaces(kind))
      .map((limit) => ({ limit, mark: "", cost: 0 }));
    await Promise.all([check, store.finish({ process: "p", number: 2, check: 1, parts }, never)]);
    expect((await store.inspect(limits, never))[0]?.left).toBe(3);
  });

  it("takes no place after the end of its work: a renewal", async () => {
    const { store, forgetScripts, letGo } = openStore();
    const { limits } = await store.check(work(1), never);
    const places = [{ check: 1, limit, putBack: true }];
    const renew = { process: "p", places, placeLastsMs: 30_000 };
    await store.renew(renew, never);
    await store.inspect([limit], never);
    await forgetScripts();
    const giveUp = new AbortController();
    const renewal = store.renew(renew, giveUp).catch(() => "given up");
    giveUp.abort();
    const parts = [{ limit, mark: limits[0]?.mark ?? "", cost: 0 }];
    await store.finish({ process: "p", number: 2, check: 1, parts }, never);
    letGo();
    expect(await renewal).toBe("given up");
    expect((await store.inspect([limit], never))[0]?.left).toBe(3);
  });
});
