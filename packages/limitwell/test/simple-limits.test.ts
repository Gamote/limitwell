import { getEventListeners } from "node:events";
import { expect, it, vi } from "vitest";
import { concurrency, defineLimits, failures, memory, rate, skip } from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { follow, moveTimeByHand, pass } from "./moved-time.ts";

moveTimeByHand();

const MINUTE = { minutes: 1 };

function openLimits() {
  const store = new BreakableStore();
  const allowed = { perUser: rate(5, MINUTE), once: rate(1, MINUTE), open: concurrency(5) };
  const limits = defineLimits(allowed, { store, log: () => undefined });
  return { store, limits, signal: new AbortController().signal };
}

it("tells a mistake in the cost of simple limits too", async () => {
  const { limits } = openLimits();
  const options = { cost: { tokens: 1 } } as unknown as { signal: AbortSignal };
  await expect(limits.hold({ open: "ada" }, options)).rejects.toThrow('No limit counts "tokens"');
});

it("refuses a name that is no limit, also when it is skipped", async () => {
  const limits = defineLimits({ perUser: rate(5, MINUTE) }, { log: () => undefined });
  const who = { perUser: "ada", perTeam: skip } as { perUser: string };
  await expect(limits.take(who)).rejects.toThrow('There is no limit called "perTeam"');
  expect(await limits.inspect({ perUser: "ada" })).toMatchObject({ perUser: { left: 5 } });
});

it.each([
  ["memory", () => memory()],
  ["another store", () => new BreakableStore()],
])(
  "refuses to take open work and failed attempts, also when they are skipped, over %s",
  async (_, open) => {
    const limits = defineLimits(
      { perUser: rate(5, MINUTE), open: concurrency(2), signIns: failures(3, MINUTE) },
      { store: open(), log: () => undefined },
    );
    for (const name of ["open", "signIns"]) {
      const who = { perUser: "ada", [name]: skip } as { perUser: string };
      await expect(limits.take(who)).rejects.toThrow(`"${name}" counts until the work has ended`);
    }
    expect(await limits.inspect({ perUser: "ada" })).toMatchObject({ perUser: { left: 5 } });
  },
);

it("asks the store nothing for a request whose caller has left before it asks", async () => {
  const { store, limits } = openLimits();
  const signal = AbortSignal.abort();
  const left = { ok: false, reason: "CALLER_LEFT" };
  expect(await limits.hold({ open: "ada" }, { signal })).toMatchObject(left);
  expect(await limits.take({ perUser: "ada" }, { signal })).toMatchObject(left);
  expect(store.checks).toEqual([]);
});

it("leaves no listener on a signal that lives long, whether the store answers or fails", async () => {
  const { store, limits, signal } = openLimits();
  for (const network of [Network.UP, Network.FAILS]) {
    store.network = network;
    await limits.run({ open: "ada" }, () => undefined, { signal });
  }
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

it("lets nobody in whose answer comes while the app closes, which waits for it", async () => {
  const { store, limits } = openLimits();
  store.answersAfterMs = 200;
  const asked = follow(limits.take({ perUser: "ada" }));
  store.answersAfterMs = 0;
  const closed = follow(limits.close({ within: { seconds: 1 } }));
  await pass(199);
  expect(closed.afterMs).toBeUndefined();
  await pass(2);
  expect(asked.answer).toMatchObject({ ok: false, reason: "CLOSING" });
  expect(closed.afterMs).toBe(200);
});

it("lets in whoever came first while the store is away, whether they can leave or not", async () => {
  const { store, limits, signal } = openLimits();
  store.network = Network.NO_CONNECTION;
  await limits.reset({ once: "ada" }).catch(() => undefined);
  const first = limits.take({ once: "ada" });
  const second = limits.take({ once: "ada" }, { signal });
  expect([(await first).ok, (await second).ok]).toEqual([true, false]);
});

it("makes no random name for this process before work stays open, since Node loads a lot for one", async () => {
  const random = vi.spyOn(crypto, "getRandomValues");
  const limits = defineLimits(
    { perUser: rate(5, MINUTE), open: concurrency(5) },
    { log: undefined, observe: [{ decision: () => undefined }] },
  );
  await limits.take({ perUser: "ada" });
  expect(random).not.toHaveBeenCalled();
  await limits.hold({ open: "ada" });
  expect(random).toHaveBeenCalledOnce();
});
