import { concurrency, failures, rate } from "limitwell";
import { expect, it } from "vitest";
import { beforeHandler, fastifyLimiter } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, settle } from "./moved-time.ts";
import { play } from "./random-app.ts";
import { randomFrom } from "./random-from.ts";
import {
  BEHIND_ANSWER,
  HANDLERS,
  mayEndDuringAnswer,
  mayEndUnseen,
  type Plan,
  planApp,
  STEP_MS,
} from "./random-plan.ts";
import { byAddress, type Connection, describeEachConnection, me, watchLimits } from "./test-app.ts";

moveTimeByHand();

/**
 * New ones in every run. One that fails says its seed, and `SEED=<that> APPS=1 pnpm exec vitest run random-apps` repeats
 * it. For a longer look: `APPS=100 pnpm exec vitest run random-apps --testTimeout=600000`.
 */
const APPS_IN_ONE_TEST = Number(process.env["APPS"] ?? 5);
const FIRST = Number(process.env["SEED"] ?? Math.floor(Math.random() * 1_000_000));
const ATTEMPTS = 1000;

/** What is wrong with a random app, or nothing. */
async function compare(plan: Plan, connection: Connection): Promise<readonly string[]> {
  const { limits, codes } = watchLimits({
    calls: rate(1000, { days: 1 }),
    open: concurrency(1000),
    signIns: failures(ATTEMPTS, { days: 1 }),
  });
  const limiter = fastifyLimiter(limits, { failed: (_request, reply) => reply.statusCode === 401 });
  const open = plan.isLate ? beforeHandler(byAddress) : byAddress;
  const without = await play(plan, connection);
  const second = watchLimits({ open: concurrency(1000) }).limits;
  const limited = await play(plan, connection, async (app) => {
    await app.register(limiter, { calls: byAddress, open, signIns: byAddress });
    if (plan.hasTwoLimiters) await app.register(fastifyLimiter(second), { open });
  });
  const openOf = async ({ inspect }: Pick<typeof second, "inspect">) =>
    1000 - ((await inspect({ open: me })).open?.left ?? 0);
  const countOpen = () =>
    Promise.all((plan.hasTwoLimiters ? [limits, second] : [limits]).map(openOf));
  const faults: string[] = [];
  const bodyEndsAt = plan.body === "slow" ? 1300 : 0;
  for (let now = 0; now < bodyEndsAt + 600; now += STEP_MS) {
    await settle();
    for (const { sent, endBody } of [without, limited]) {
      if (now === plan.leavesAfterMs) await sent.leave();
      if (now === bodyEndsAt && plan.body === "slow") await endBody();
    }
    await settle();
    if (limited.isWorking() && (await countOpen()).includes(0))
      faults.push(`at ${now} ms something works that holds no place`);
    await pass(STEP_MS);
  }
  if (mayEndUnseen(plan)) await pass(31 * SECOND);

  const { events } = limited;
  const answers = await Promise.all([without.answer, limited.answer]);
  if (answers[0].text !== answers[1].text)
    faults.push(`answers ${answers.map(({ text }) => text).join(" / ")}`);
  if (!doesTheSame(plan, without.events, events))
    faults.push(`does [${without.events}] / [${events}]`);

  if (limited.countTaken() > without.countTaken())
    faults.push("something that a hook took is never given back");

  const left = await limits.inspect({ signIns: me });
  if ((await countOpen()).some((open) => open > 0)) faults.push("a place is still taken");
  const failed = ATTEMPTS - (left.signIns?.left ?? 0);
  if (failed !== (isWrong(plan, events) ? 1 : 0))
    faults.push(`${failed} attempts count as failed after [${events}]`);
  const isReported = codes().includes("FAILURE_NOT_LIMITED");
  if (plan.leavesAfterMs === undefined && isReported !== isRefusedAboveUs(plan, events))
    faults.push(`reports [${codes()}]`);
  return faults;
}

function doesTheSame(plan: Plan, without: readonly string[], limited: readonly string[]): boolean {
  if (plan.leavesAfterMs === undefined) return isSameWork(without, limited);
  // Once the caller has left, no later hook and no handler begins, since it would work for nobody. Only the hooks behind
  // the answer run, also where Fastify itself would wait for ever for a body that nobody sends any more.
  if (!limited.includes("handler begins"))
    return limited.every((event) => without.includes(event) || isBehindAnswer(plan, event));
  // Before 5.12.9, Fastify answers such a request by itself, and drops the answer of the app. With us it is the other
  // way round, so the hooks behind the answer meet another one.
  const beforeAnswer = (events: readonly string[]) =>
    events.filter((event) => !isBehindAnswer(plan, event));
  return isSameWork(beforeAnswer(without), beforeAnswer(limited));
}

/** In whatever order: what a handler does behind its answer and what a hook does there have none. */
function isSameWork(some: readonly string[], others: readonly string[]): boolean {
  return some.toSorted().join() === others.toSorted().join();
}

/** Each `refuses` stands for a 401, also when nobody was there any more to get it. */
function isWrong(plan: Plan, events: readonly string[]): boolean {
  if (isRefusedAboveUs(plan, events)) return false;
  // When the caller left before the handler, nothing was tried, whatever a hook behind the answer makes of that.
  const isTried = events.includes("handler begins");
  return events.some(
    (event) => event.endsWith(" refuses") && (isTried || !isBehindAnswer(plan, event)),
  );
}

/** The limiter never meets such a request. It reports it when somebody still waits for the answer. */
function isRefusedAboveUs({ above }: Plan, events: readonly string[]): boolean {
  return above?.at === "onRequest" && events.includes("above refuses");
}

function isBehindAnswer({ above, below, ofRoute }: Plan, event: string): boolean {
  const [place = ""] = event.split(" ");
  const at = new Map(Object.entries({ above, below, ofRoute })).get(place)?.at;
  return BEHIND_ANSWER.some((hook) => hook === at);
}

describeEachConnection("random apps over $protocol with $version", (connection) => {
  it.each(
    Object.keys(HANDLERS).flatMap((handler, index) => [
      { handler, index, caller: "stays" },
      { handler, index, caller: "leaves" },
    ]),
  )(
    "whose handler $handler and whose caller $caller do the same with the library as without it, count what failed, and leave nothing taken",
    async ({ handler, index, caller }) => {
      const wrong: unknown[] = [];
      for (let seed = FIRST; seed < FIRST + APPS_IN_ONE_TEST; seed++) {
        const plan = planApp(handler, caller === "leaves", randomFrom(seed * 100 + index));
        if (connection.answersTwice && mayEndDuringAnswer(plan)) continue;
        const faults = await compare(plan, connection);
        if (faults.length > 0) wrong.push({ seed, plan, faults });
      }
      expect(wrong).toEqual([]);
    },
  );
});
