import {
  concurrency,
  defineLimits,
  Every,
  failures,
  type HeldOpen,
  type Notice,
  quota,
  rate,
} from "limitwell";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { follow, pass, SECOND } from "../../limitwell/test/moved-time.ts";
import { redis } from "../src/index.ts";
import { clientKinds, documentedClientKinds, type OpenClient } from "./clients.ts";
import { type Network, openNetwork } from "./network.ts";
import { newApp } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";

/** What `redis()` has when nobody sets one. */
const DEADLINE_MS = 500;
const LIMIT = 5;

interface Place {
  readonly server: RedisServer;
  readonly network: Network;
}

interface Outage {
  readonly what: string;
  readonly begin: (place: Place) => unknown;
  readonly end: (place: Place) => unknown;
  /** The counts from before are gone. */
  readonly losesCounts?: boolean;
}

const outages: readonly Outage[] = [
  {
    what: "is killed, and comes back empty",
    begin: ({ server }) => server.kill(),
    end: ({ server }) => server.start(),
    losesCounts: true,
  },
  {
    what: "hangs",
    begin: ({ server }) => server.freeze(),
    end: ({ server }) => server.thaw(),
  },
  {
    what: "is far too slow",
    begin: ({ network }) => network.delayAnswers(4 * DEADLINE_MS),
    end: ({ network }) => network.delayAnswers(0),
  },
  {
    what: "is full",
    begin: ({ server }) => server.send("CONFIG", "SET", "maxmemory", "1"),
    end: ({ server }) => server.send("CONFIG", "SET", "maxmemory", "0"),
  },
  {
    what: "has become a replica",
    begin: ({ server }) => server.send("REPLICAOF", "127.0.0.1", "1"),
    end: ({ server }) => server.send("REPLICAOF", "NO", "ONE"),
  },
];

// Time stands still in this process until the test moves it, so a busy computer makes no request late. What the
// clients and servers send each other goes on meanwhile.
function moveTimers(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"],
  });
}

const { setTimeout: startRealTimer } = globalThis;

/** Lets the network work while time stands still. */
async function waitForNetwork(): Promise<void> {
  await new Promise<void>((resolve) => startRealTimer(resolve, 5));
}

/** Ends with a look at the store and not with time that passes, so all of them use it from then on. */
async function untilBack(
  ...processes: readonly Pick<ReturnType<typeof openProcess>, "usesStore">[]
): Promise<void> {
  const useStore = async () => {
    const all = await Promise.all(processes.map(({ usesStore }) => usesStore()));
    return all.every(Boolean);
  };
  while (!(await useStore())) {
    await waitForNetwork();
    if (await useStore()) return;
    await pass(5 * SECOND);
    await waitForNetwork();
  }
}

/** Whether a request passes that may have to wait until the deadline. */
async function passes(asked: Promise<{ readonly ok: boolean }>): Promise<boolean | undefined> {
  const followed = follow(asked);
  await pass(DEADLINE_MS + 1);
  return followed.answer?.ok;
}

function openProcess({ client }: OpenClient, app: string) {
  const notices: Notice[] = [];
  const limits = defineLimits(
    {
      perUser: rate(LIMIT, { hours: 1 }),
      open: concurrency(2),
      signIns: failures(LIMIT, { hours: 1 }),
      yearly: quota(LIMIT, Every.YEAR),
      guesses: rate(1, { minutes: 1 }, { block: { for: { hours: 1 } } }),
    },
    { store: redis(client, { app }), log: (notice) => void notices.push(notice) },
  );
  const codes = () => notices.map(({ code }) => code);
  /** So many requests at one moment, and how long the slowest one took. */
  const askAtOnce = async (times: number, caller: string) => {
    const asked = Array.from({ length: times }, () => follow(limits.take({ perUser: caller })));
    await pass(DEADLINE_MS + 1);
    return {
      passed: asked.filter(({ answer }) => answer?.ok).length,
      answered: asked.filter(({ answer }) => answer !== undefined).length,
      slowestMs: Math.max(...asked.map(({ afterMs = Number.POSITIVE_INFINITY }) => afterMs)),
    };
  };
  /** Whether this process counts in the store. Rejected while it doesn't, and then the store is asked beside it. */
  const usesStore = () =>
    limits.inspect({ perUser: "somebody" }).then(
      () => true,
      () => false,
    );
  return { limits, notices, codes, askAtOnce, usesStore };
}

describe.each(programs)("when $name", (program) => {
  let place: Place;
  beforeEach(async () => {
    const server = await startServer(program);
    place = { server, network: await openNetwork(server.socket) };
    moveTimers();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await place.network.close();
    await place.server.close();
  });

  describe.each(outages)("$what", ({ begin, end, losesCounts = false }) => {
    it.each(clientKinds)(
      "no request fails or waits longer than the deadline, and then all count together again: $name",
      async ({ open }) => {
        const app = newApp();
        const clients = [open(place.network.socket), open(place.network.socket)] as const;
        const one = openProcess(clients[0], app);
        const two = openProcess(clients[1], app);
        try {
          for (const { limits } of [one, two]) {
            expect((await limits.take({ perUser: "before" })).ok).toBe(true);
            // The first answer leads to two questions, one after the other. Only then does the store know what it can lose.
            for (let i = 0; i < 2; i++) {
              await limits.inspect({ perUser: "before" });
              await waitForNetwork();
            }
          }
          const work = await one.limits.hold({ open: "ada", signIns: "ada" });
          if (!work.ok) throw new Error(`refused by ${work.limit}`);

          await begin(place);
          const first = await one.askAtOnce(20, "ada");
          expect(first).toMatchObject({ answered: 20, passed: LIMIT });
          expect(first.slowestMs).toBeLessThanOrEqual(DEADLINE_MS + 1);
          const second = await one.askAtOnce(20, "bob");
          expect(second).toEqual({ answered: 20, passed: LIMIT, slowestMs: 0 });
          expect(await two.askAtOnce(20, "ada")).toMatchObject({ answered: 20, passed: LIMIT });

          await end(place);
          await untilBack(one, two);
          const taken = [];
          for (const { limits } of [one, two, one, two, one, two])
            taken.push((await limits.take({ perUser: "after" })).ok);
          expect(taken).toEqual([true, true, true, true, true, false]);
          const { perUser } = await two.limits.inspect({ perUser: "before" });
          expect(perUser?.left).toBe(losesCounts ? LIMIT : LIMIT - 2);
          await untilOpen(two.limits, 1);
          await (work as HeldOpen<"open" | "signIns", never, true>).end({ failed: true });
          await untilOpen(two.limits, 2);
          // An attempt that the store has lost is never put back, since it may have been counted as a failure already.
          const { signIns } = await two.limits.inspect({ signIns: "ada" });
          expect(signIns?.left).toBe(losesCounts ? LIMIT : LIMIT - 1);

          for (const { notices } of [one, two]) {
            const other = codesOnce(notices).filter((code) => code !== "STORE_FORGETS");
            expect(other).toEqual(["STORE_DOWN", "STORE_BACK"]);
            const lost = notices.filter(({ message }) => message.includes("without its counts"));
            expect(lost).toHaveLength(losesCounts ? 1 : 0);
          }
        } finally {
          await one.limits.close({ within: { seconds: 0 } });
          await two.limits.close({ within: { seconds: 0 } });
          for (const client of clients) client.close();
        }
      },
    );

    // What the process remembers is the same with every client.
    it.each(clientKinds.slice(0, 1))(
      "a caller who is kept out stays out, and a quota doesn't begin again: $name",
      async (kind) => {
        const client = kind.open(place.network.socket);
        const { limits, usesStore } = openProcess(client, newApp());
        try {
          expect((await limits.take({ guesses: "eve" })).ok).toBe(true);
          expect((await limits.take({ guesses: "eve" })).ok).toBe(false);
          expect((await limits.take({ yearly: "ada" })).ok).toBe(true);

          await begin(place);
          expect(await passes(limits.take({ guesses: "eve" }))).toBe(false);
          const taken = [];
          for (let i = 0; i < LIMIT; i++) taken.push(await passes(limits.take({ yearly: "ada" })));
          expect(taken).toEqual([true, true, true, true, false]);

          await end(place);
          await untilBack({ usesStore });
          expect((await limits.take({ guesses: "eve" })).ok).toBe(losesCounts);
          const { yearly } = await limits.inspect({ yearly: "ada" });
          // Those of meanwhile that have reached it late are counted as well: they have passed.
          expect(yearly?.left).toBeLessThanOrEqual(losesCounts ? LIMIT : LIMIT - 1);
        } finally {
          await limits.close({ within: { seconds: 0 } });
          client.close();
        }
      },
    );
  });

  it("a request that both scripts are asked about waits for one deadline, and not for two", async () => {
    const app = newApp();
    const clients = [0, 1].map(() => clientKinds[0]?.open(place.network.socket) as OpenClient);
    const [one, two] = clients.map((client) => openProcess(client, app)) as [
      ReturnType<typeof openProcess>,
      ReturnType<typeof openProcess>,
    ];
    try {
      for (const { limits } of [one, two]) void (await limits.take({ perUser: "bob" })).ok;
      await one.usesStore();
      // The short script has no rule for a pause, and this process doesn't know of it.
      await two.limits.pause({ perUser: "ada" }, { minutes: 1 });
      expect((await one.limits.inspect({ perUser: "ada" })).perUser?.left).toBe(0);
      place.network.delayAnswers(0.8 * DEADLINE_MS);
      const asked = await one.askAtOnce(1, "ada");
      expect(asked).toMatchObject({ answered: 1, passed: 1 });
      expect(asked.slowestMs).toBeLessThanOrEqual(DEADLINE_MS + 1);
      expect(one.notices.length).toBeGreaterThan(0);
    } finally {
      place.network.delayAnswers(0);
      for (const { limits } of [one, two]) await limits.close({ within: { seconds: 0 } });
      for (const client of clients) client.close();
    }
  });

  // A function can't tell whether it is connected.
  it.each(clientKinds.filter(({ name }) => name !== "a function"))(
    "isn't there yet, only the first request waits, and no other is charged there later: $name",
    async ({ open }) => {
      await place.server.kill();
      const client = open(place.server.socket);
      const process = openProcess(client, newApp());
      const { limits, askAtOnce } = process;
      try {
        const first = await askAtOnce(1, "ada");
        expect(first).toMatchObject({ answered: 1, passed: 1 });
        expect(first.slowestMs).toBeLessThanOrEqual(DEADLINE_MS + 1);
        expect(await askAtOnce(3, "ada")).toEqual({ answered: 3, passed: 3, slowestMs: 0 });

        await place.server.start();
        await untilBack(process);
        // node-redis keeps a command for five seconds at most.
        const { perUser } = await limits.inspect({ perUser: "ada" });
        expect(perUser?.left).toBeGreaterThanOrEqual(LIMIT - 1);
      } finally {
        await limits.close({ within: { seconds: 0 } });
        client.close();
      }
    },
  );

  // A function can't tell, so its first requests wait until the deadline.
  it.each(clientKinds.filter(({ name }) => name !== "a function"))(
    "nobody waits once the connection is lost, and nothing piles up: $name",
    async ({ open }) => {
      const app = newApp();
      const client = open(place.server.socket);
      const { limits, askAtOnce, codes } = openProcess(client, app);
      try {
        // The first answer can come a moment before the client says that it is connected.
        for (let i = 0; i < 2; i++) void (await limits.take({ perUser: "ada" })).ok;
        await place.server.kill();
        while (client.isConnected?.()) await waitForNetwork();
        const asked = await askAtOnce(1, "ada");
        expect(asked).toEqual({ answered: 1, passed: 1, slowestMs: 0 });
        expect(codes()).toEqual(["STORE_DOWN"]);
      } finally {
        await limits.close({ within: { seconds: 0 } });
        client.close();
      }
    },
  );

  it.each(documentedClientKinds)(
    "vanishes and leaves its connections open, the client gives them up, and the counts go on: $name",
    async ({ open, sendsAgain }) => {
      const client = open(place.network.socket);
      const process = openProcess(client, newApp());
      const { limits, askAtOnce, notices } = process;
      try {
        for (let i = 0; i < 2; i++) void (await limits.take({ perUser: "ada" })).ok;
        const foundAgain = place.network.vanish();
        expect(await askAtOnce(1, "ada")).toMatchObject({ answered: 1, passed: 1 });
        await pass(15 * SECOND);
        // node-redis measures the silence on a clock that no test can move, so time goes on by itself until it is over.
        // The 3 s of the documentation are tried as they are: they have to end before Limitwell asks again.
        vi.setTimerTickMode("interval");
        await foundAgain;
        vi.setTimerTickMode("manual");
        await untilBack(process);
        const { perUser } = await limits.inspect({ perUser: "ada" });
        expect(perUser?.left).toBe(LIMIT - (sendsAgain ? 3 : 2));
        expect(codesOnce(notices)).toEqual(["STORE_DOWN", "STORE_BACK"]);
      } finally {
        await limits.close({ within: { seconds: 0 } });
        client.close();
      }
    },
  );

  it.each(clientKinds)(
    "an app can start before it, and then all count together: $name",
    async ({ open }) => {
      await place.server.kill();
      const app = newApp();
      const clients = [open(place.server.socket), open(place.server.socket)] as const;
      const one = openProcess(clients[0], app);
      const two = openProcess(clients[1], app);
      try {
        for (const { askAtOnce } of [one, two]) {
          const first = await askAtOnce(20, "ada");
          expect(first).toMatchObject({ answered: 20, passed: LIMIT });
          expect(first.slowestMs).toBeLessThanOrEqual(DEADLINE_MS + 1);
          const second = await askAtOnce(20, "bob");
          expect(second).toEqual({ answered: 20, passed: LIMIT, slowestMs: 0 });
        }
        await place.server.start();
        await untilBack(one, two);
        const taken = [];
        for (const { limits } of [one, two, one, two, one, two])
          taken.push((await limits.take({ perUser: "after" })).ok);
        expect(taken).toEqual([true, true, true, true, true, false]);
        for (const { notices } of [one, two])
          expect(codesOnce(notices)).toEqual(["STORE_DOWN", "STORE_BACK"]);
      } finally {
        await one.limits.close({ within: { seconds: 0 } });
        await two.limits.close({ within: { seconds: 0 } });
        for (const client of clients) client.close();
      }
    },
  );
});

/** Without the line that names the reason, when the first one could only say that no answer came. */
function codesOnce(notices: readonly Notice[]): readonly string[] {
  const isReason = ({ message }: Notice, at: number) =>
    notices[at - 1]?.message.includes("No answer within") &&
    message.endsWith("the client has no connection to Redis");
  return notices.filter((notice, at) => !isReason(notice, at)).map(({ code }) => code);
}

/** The place of open work comes back into the store beside the requests, so it may be there a little later. */
async function untilOpen(
  limits: ReturnType<typeof openProcess>["limits"],
  left: number,
): Promise<void> {
  let isSo = false;
  while (!isSo) {
    isSo = (await limits.inspect({ open: "ada" })).open?.left === left;
    await pass(20);
  }
}
