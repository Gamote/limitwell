import type { StoreLimit } from "../store.js";
import { expectBetween, expectSame } from "./expect.js";
import {
  everyKind,
  everyKindWithoutPlaces,
  exactFailures,
  exactRate,
  longQuota,
  openWork,
  rateAtPace,
} from "./limits.js";
import { atOnce } from "./store-process.js";
import { defineStoreTest } from "./store-test.js";
import { DAY_MS, HOUR_MS } from "./time.js";

const ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
] as const;

export const decidingTests = [
  defineStoreTest({
    name: "of 1,000 requests at the same moment, exactly as many pass as fit",
    test: async ({ processes }) => {
      for (const { what, limit } of everyKind(5, HOUR_MS)) {
        const all = await atOnce(1000, processes, (process) => process.check(limit));
        const passed = all.filter(({ admitted }) => admitted).length;
        expectSame(passed, 5, `${what} of 5: how many of 1,000 passed`);
        expectSame(await processes[1].left(limit), 0, `${what} of 5: what is left`);
      }
    },
  }),

  defineStoreTest({
    name: "after each request exactly the rest is left, up to the last unit",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of [
        ...everyKind(1, HOUR_MS, { key: "1" }),
        ...everyKind(6, HOUR_MS),
      ]) {
        const own = { ...limit, key: `${limit.key}-${what}` };
        for (let left = limit.size - 1; left >= 0; left--) {
          const { admitted, first } = await one.check(own);
          const which = `${what} of ${limit.size}, request ${limit.size - left}`;
          expectSame([admitted, first.left], [true, left], `${which}: \`admitted\` and \`left\``);
          expectSame(await two.left(own), left, `${which}: what another process sees`);
        }
        const { admitted, first } = await two.check(own);
        expectSame(
          [admitted, first.left],
          [false, 0],
          `${what}, one too many: \`admitted\` and \`left\``,
        );
      }
    },
  }),

  defineStoreTest({
    name: "a limit can be a million million, and all of it is counted",
    test: async ({ processes: [one, two] }) => {
      const most = 1e12;
      for (const { what, limit } of everyKindWithoutPlaces(most, 366 * DAY_MS)) {
        const work = await one.check({ ...limit, units: 0.6 * most });
        const look = await two.inspect({ ...limit, units: 0.6 * most });
        const which = `${what}, 600,000 million of a million million used`;
        expectSame(look.room, false, `${which}: \`room\` for as much again`);
        expectBetween(look.left, 0.4 * most, 0.41 * most, `${which}: \`left\``);
        await one.finish(work, 0.005 * most);
        const next = await two.check({ ...limit, units: 0.99 * most });
        expectSame(next.admitted, true, `${what}: 990,000 million more beside 5,000 million`);
      }
    },
  }),

  defineStoreTest({
    name: "a refused request leaves every count as it was, and a smaller one that fits still passes",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKind(10, HOUR_MS)) {
        await one.check({ ...limit, units: 6 });
        for (let i = 1; i <= 20; i++) {
          const { admitted, first } = await two.check({ ...limit, units: 5 });
          expectSame([admitted, first.left], [false, 4], `${what}, 5 where 4 are left, try ${i}`);
        }
        const { admitted, first } = await two.check({ ...limit, units: 4 });
        expectSame([admitted, first.left], [true, 0], `${what}, 4 where 4 are left`);
      }
    },
  }),

  defineStoreTest({
    name: "when one limit has no room, none of them is charged, whatever their order",
    test: async ({ processes: [one, two] }) => {
      const makers: readonly (readonly ((size: number, key: string) => StoreLimit)[])[] = [
        [
          (size, key) => exactRate(size, HOUR_MS, { key }),
          (size, key) => openWork(size, { key }),
          (size, key) => exactFailures(size, HOUR_MS, { key }),
        ],
        [
          (size, key) => longQuota(size, { key }),
          (size, key) => rateAtPace(size, HOUR_MS, { key }),
          (size, key) => openWork(size, { key }),
        ],
      ];
      const rows = makers.flatMap((three, i) => [0, 1, 2].map((full) => ({ three, i, full })));
      for (const { three, i, full } of rows) {
        const size = (index: number) => (index === full ? 1 : 3);
        const limits = three.map((make, index) => make(size(index), `${i}-${full}-${index}`));
        const before = [0, 1, 2].map((index) => size(index) - 1);
        await one.check(limits);
        for (const order of ORDERS) {
          const asked = order.map((index) => limits[index] as StoreLimit);
          const which = `the order ${asked.map(({ kind }) => kind).join(", ")}, limit ${full} full`;
          const refused = await two.check(asked);
          expectSame(refused.admitted, false, `${which}: \`admitted\``);
          const left = await Promise.all(limits.map((limit) => one.left(limit)));
          expectSame(left, before, `${which}: what is left at each`);
        }
      }
    },
  }),

  defineStoreTest({
    name: "a caller who is over its own limit takes nothing from a limit for everybody",
    test: async ({ processes }) => {
      const own = rateAtPace(5, HOUR_MS);
      const everybody = exactRate(100, HOUR_MS);
      const all = await atOnce(500, processes, (process) => process.check([everybody, own]));
      expectSame(all.filter(({ admitted }) => admitted).length, 5, "how many of 500 passed");
      expectSame(await processes[0].left(everybody), 95, "what is left for everybody");
    },
  }),

  defineStoreTest({
    name: "requests that name the same limits in different orders can come at the same moment",
    test: async ({ processes }) => {
      const limits = [exactRate(5, HOUR_MS), openWork(7), rateAtPace(9, HOUR_MS)];
      const all = await atOnce(300, processes, (process, i) => {
        const order = ORDERS[i % ORDERS.length] ?? ORDERS[0];
        return process.check(order.map((index) => limits[index] as StoreLimit));
      });
      expectSame(all.filter(({ admitted }) => admitted).length, 5, "how many of 300 passed");
      const left = await Promise.all(limits.map((limit) => processes[0].left(limit)));
      expectSame(left, [0, 2, 4], "what is left at each limit");
    },
  }),

  defineStoreTest({
    name: "the same number from two processes is two checks, and each ends its own work",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of everyKind(5, HOUR_MS)) {
        const first = await one.check(limit);
        const second = await two.check(limit);
        expectSame(second.number, first.number, "the test itself: the numbers of the two checks");
        expectSame(second.first.left, 3, `${what}: what is left after both`);
        await one.finish(first, 0);
        expectSame(await two.left(limit), 4, `${what}: what is left when one has ended`);
        await two.finish(second, 0);
        expectSame(await one.left(limit), 5, `${what}: what is left when both have ended`);
      }
    },
  }),

  defineStoreTest({
    name: "a request that nobody waits for any more counts at all of its limits or at none",
    test: async ({ processes }) => {
      const limits = [rateAtPace(50, HOUR_MS), exactRate(50, HOUR_MS), openWork(50)];
      const [one] = processes;
      await atOnce(20, processes, (process) => process.giveUpCheck(limits));
      const looks = await one.inspectAll(limits.map((limit) => ({ ...limit, units: 0 })));
      const left = looks.map((look) => look.left);
      expectSame(
        left,
        left.map(() => left[0]),
        "what is left at each limit",
      );
      expectSame((await one.check(limits)).admitted, true, "the next request passes");
    },
  }),

  defineStoreTest({
    name: "keys that look alike are counted apart, and so are limits with unusual names",
    test: async ({ processes: [one, two] }) => {
      const keys = [
        "caller",
        "Caller",
        "caller1",
        "caller:1",
        "caller-1",
        "c_ller",
        "c.ller",
        "call",
      ];
      const names = ["__proto__", "constructor", "toString", "Limit", "limit"];
      for (const { what, limit } of everyKind(2, HOUR_MS)) {
        const all = [
          ...keys.map((key) => ({ ...limit, key: `${what}:${key}`.replaceAll(" ", "-") })),
          ...names.map((name) => ({ ...limit, key: `${limit.key}:${name}`, name })),
        ];
        await Promise.all(all.map((own) => one.check(own)));
        const left = await Promise.all(all.map((own) => two.left(own)));
        expectSame(
          left,
          all.map(() => 1),
          `${what}: what is left after one request at each`,
        );
      }
    },
  }),
];
