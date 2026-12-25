import { expectBetween, expectSame, expectTrue } from "./expect.js";
import { type Charge, charge, countUse, expectNoPeriodOver } from "./expected-use.js";
import { bothFailures, exactFailures, failuresAtPace, type NamedLimit } from "./limits.js";
import { createRandom } from "./random.js";
import { atOnce, type Checked, type StoreProcess } from "./store-process.js";
import { defineStoreTest, Need } from "./store-test.js";
import { expectInTime, HOUR_MS, type TestClock, timeLeft, waitInRealTime } from "./time.js";

const MINUTE_MS = 60_000;
const NOT_YET = Number.POSITIVE_INFINITY;

interface Attempt {
  readonly process: StoreProcess;
  readonly began: Checked;
  readonly endsAt: number;
  readonly failed: number;
  endedAt: number;
}

export const failureTests = [
  defineStoreTest({
    name: "a right attempt costs nothing, and leaves earlier failures as they were",
    test: async ({ processes: [one, two] }) => {
      for (const { what, limit } of bothFailures(5, HOUR_MS)) {
        const outcomes = [1, 1, 1, 1, 0, 0, 1];
        let left = 5;
        for (const [i, failed] of outcomes.entries()) {
          const attempt = await one.check(limit);
          const which = `${what} of 5, attempt ${i + 1}`;
          expectSame(
            [attempt.admitted, attempt.first.left],
            [true, left - 1],
            `${which}, while it runs`,
          );
          await one.finish(attempt, failed);
          left -= failed;
          expectSame(
            await two.left(limit),
            left,
            `${which}, which ${failed ? "failed" : "was right"}: \`left\``,
          );
        }
        expectSame(
          (await two.check(limit)).admitted,
          false,
          `${what}, after 5 failures: \`admitted\``,
        );
      }
    },
  }),

  defineStoreTest({
    name: "no period holds more failures than the limit, however the attempts overlap",
    test: async ({ processes, clock }) => {
      const limits: NamedLimit[] = [
        { what: "5 failures in 250 ms, counted exactly", limit: exactFailures(5, 250) },
        {
          what: "20 failures in 250 ms at a pace, burst 4",
          limit: failuresAtPace(20, 250, { burst: 4 }),
        },
      ];
      await clock.runAll(limits, (named) => tryAndFail(clock, processes, named, 1200));
    },
  }),

  defineStoreTest({
    name: "an attempt whose end nobody told is a failure from the time its place ended, and only once",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [died, other], clock }) => {
      await clock.runAll(bothFailures(3, 300), async ({ what, limit }) => {
        const first = await died.check(limit, 60);
        const second = await died.check(limit, 60);
        const two = { ...limit, units: 2 };
        await clock.waitSince(second, 100);
        const expectFailures = (
          which: string,
          answer: Pick<Checked, "first" | "sentAt" | "answeredAt">,
        ) => {
          // Two that have failed leave 1 of 3. For 2 one of them has to go: a period, or 100 ms for a unit.
          const lasts = limit.countsForMs > 0 ? 60 + 300 + limit.groupMs : 60 + 100;
          const [, most] = timeLeft(lasts, limit.countsForMs > 0 ? first : second, answer);
          const [least] = timeLeft(lasts - limit.groupMs, first, answer);
          const told = answer.first.room ? 0 : answer.first.waitMs;
          expectBetween(told, least, most, `${what}, ${which}: \`waitMs\` for 2 of 3`);
        };
        const look = await other.inspect(two);
        expectFailures("before anybody has asked", { ...look, first: look });
        const asked = await other.check(two);
        expectFailures("the first who asks", asked);
        if (asked.admitted) await other.finish(asked, 0); // this computer was busy until there was room
        expectSame(
          await died.renew([{ work: first }]),
          [0],
          `${what}: which of one place was gone`,
        );
        await died.finish(first, 1);
        await died.finish(second, 1);
        expectFailures("after the process had told their end too late", await other.check(two));
      });
      await clock.runAll(bothFailures(6, HOUR_MS), async ({ what, limit }) => {
        const own = { ...limit, key: `${limit.key}-earlier` };
        await other.take({ ...own, units: 2 });
        const lost = await died.check(own, 40);
        await clock.waitSince(lost, 50);
        const left = [await other.left(own), (await other.check(own)).first.left];
        const which = `${what} of 6, two failed and one whose end nobody told`;
        expectSame(left, [3, 2], `${which}: what is left, before and after one more begins`);
      });
    },
  }),

  defineStoreTest({
    name: "attempts whose end nobody told have failed in the order in which their places ended",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [died, other], clock }) => {
      const limit = failuresAtPace(10, 1000);
      const long = await died.check(limit, 200);
      const short = await died.check(limit, 20);
      // After its 20 ms the short one takes 100 to drain, and it has to be through when the long one ends.
      expectInTime(200 - 20 - 100, long, short);
      await clock.waitSince(long, 205);
      const look = await other.inspect({ ...limit, units: 10 });
      const [least, most] = timeLeft(300, long, look);
      expectBetween(
        look.waitMs,
        least,
        most,
        "one place of 200 ms and one of 20 that began later: `waitMs` for all 10 units",
      );
    },
  }),

  defineStoreTest({
    name: "an attempt whose end nobody told is remembered, also when nobody asks for a while",
    needs: [Need.SHARED_STORE],
    test: async ({ processes: [died, other] }) => {
      const works = bothFailures(5, HOUR_MS).map(async ({ what, limit }) => {
        const attempts = [];
        for (let i = 0; i < 5; i++) attempts.push(await died.check(limit, 40));
        const last = attempts[4] as Checked;
        await waitInRealTime(1300);
        const look = await other.inspect(limit);
        expectSame([look.room, look.left], [false, 0], `${what} of 5: \`room\` and \`left\``);
        const [least, most] = timeLeft(40 + HOUR_MS, last, look);
        const first = timeLeft(40 + HOUR_MS, attempts[0] as Checked, look)[0];
        expectBetween(
          look.fullAgainMs,
          Math.min(least, first),
          most + 1,
          `${what}: \`fullAgainMs\``,
        );
        expectSame(
          (await other.check(limit)).admitted,
          false,
          `${what} of 5, one more: \`admitted\``,
        );
      });
      await Promise.all(works);
    },
  }),

  defineStoreTest({
    name: "attempts whose end nobody told count beside the failures from before, however late somebody asks",
    needs: [Need.SHARED_STORE, Need.MOVABLE_CLOCK],
    test: async ({ processes: [died, other], clock }) => {
      // At a pace, one of ten is back every 6 minutes. Counted exactly, those from before are back after an hour.
      for (const [limit, afterMs, left] of [
        [failuresAtPace(10, HOUR_MS), 37 * MINUTE_MS, 6],
        [exactFailures(10, HOUR_MS), 63 * MINUTE_MS, 5],
      ] as const) {
        await other.take({ ...limit, units: 5 });
        let last = await died.check(limit, 5 * MINUTE_MS);
        for (let i = 0; i < 4; i++) last = await died.check(limit, 5 * MINUTE_MS);
        await clock.waitSince(last, afterMs);
        const what = `${limit.name}, 5 had failed before 5 whose places ended after 5 minutes: what is left`;
        expectSame(await other.left(limit), left, what);
      }
    },
  }),

  defineStoreTest({
    name: "failures and open attempts share the room, and each gives back only its own",
    test: async ({ processes: [one, two], clock }) => {
      await clock.runAll(bothFailures(3, 200), async ({ what, limit }) => {
        const running = await one.check(limit);
        const { counted } = await two.take({ ...limit, units: 2 });
        const refused = await two.check(limit);
        expectInTime(66, counted, refused);
        const answer = [refused.admitted, refused.first.left, refused.first.waitMs];
        expectSame(answer, [false, 0, undefined], `${what} of 3, two failed and one still runs`);
        const { fullAgainMs } = await two.inspect(limit);
        await clock.waitAsTold(fullAgainMs);
        expectSame(
          await two.left(limit),
          2,
          `${what} of 3, both failures are over: what is left beside the open one`,
        );
        await one.finish(running, 0);
        expectSame(await two.left(limit), 3, `${what} of 3, the open one was right: \`left\``);
      });
    },
  }),
];

/** Attempts of random length that overlap, and of which half fail. Afterwards each answer is looked at. */
async function tryAndFail(
  clock: TestClock,
  processes: readonly StoreProcess[],
  { what, limit }: NamedLimit,
  lastsMs: number,
): Promise<void> {
  const random = createRandom(1);
  const failures: Charge[] = [];
  const refusals: Checked[] = [];
  const attempts: Attempt[] = [];
  const end = async (attempt: Attempt): Promise<void> => {
    const ended = await attempt.process.finish(attempt.began, attempt.failed);
    attempt.endedAt = ended.answeredAt;
    if (attempt.failed === 1) failures.push(charge(1, ended));
  };
  const until = clock.now() + lastsMs;
  while (clock.now() < until) {
    const due = attempts.filter(
      ({ endsAt, endedAt }) => endsAt <= clock.now() && endedAt === NOT_YET,
    );
    const ends = due.map(end);
    await atOnce(4, processes, async (process) => {
      const began = await process.check(limit);
      if (!began.admitted) return void refusals.push(began);
      const endsAt = clock.now() + random(25);
      attempts.push({ process, began, endsAt, failed: random(2), endedAt: NOT_YET });
    });
    await Promise.all(ends);
    await clock.waitFor(2);
  }
  expectNoPeriodOver(limit, failures, what);
  for (const refused of refusals) {
    const open = attempts.filter(({ began, endedAt }) => {
      return began.sentAt < refused.answeredAt && refused.sentAt < endedAt;
    }).length;
    const { most } = countUse(limit, failures, refused);
    const message = `${what}: refused with ${open} attempts running and at most ${most.toFixed(2)} failures`;
    expectTrue(open + most + 1 > limit.size, message);
  }
}
