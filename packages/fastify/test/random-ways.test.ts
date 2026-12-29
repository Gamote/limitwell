import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  defineLimits,
  Every,
  type LimitMap,
  memory,
  type Notice,
  type Observer,
  OverLimit,
  Override,
  quota,
  rate,
  skip,
} from "limitwell";
import { expect, it } from "vitest";
import { beforeHandler, fastifyLimiter, HeaderStyle } from "../src/index.ts";
import { waitAtMost } from "./connections.ts";
import { DAY, moveTimeByHand, pass, passToNext, SECOND, settle, until } from "./moved-time.ts";
import { play } from "./random-app.ts";
import { type Random, randomFrom } from "./random-from.ts";
import { HANDLERS, mayEndDuringAnswer, type Plan, planApp } from "./random-plan.ts";
import { SlowStore } from "./slow-store.ts";
import {
  byAddress,
  type Connection,
  describeEachConnection,
  holdAlways,
  me,
  watchLimits,
} from "./test-app.ts";

moveTimeByHand();

/** As in the other random apps: `SEED=<that> APPS=1 pnpm exec vitest run random-ways` repeats one that failed. */
const APPS_IN_ONE_TEST = Number(process.env["APPS"] ?? 3);
const FIRST = Number(process.env["SEED"] ?? Math.floor(Math.random() * 1_000_000));
const TIME_MS = 2000;
const BODY_ENDS_AFTER_MS = 1300;

const minute = { minutes: 1 } as const;

type NameCaller = (request: FastifyRequest) => unknown;

/** Names somebody else each time that it is asked about a request, and at last always the same. */
function nameInTurn(...names: readonly unknown[]): NameCaller {
  const asked = new WeakMap<FastifyRequest, number>();
  return (request) => {
    const times = asked.get(request) ?? 0;
    asked.set(request, times + 1);
    return names[Math.min(times, names.length - 1)];
  };
}

/** What the functions of an app may say about the caller. */
const CALLERS: Readonly<Record<string, NameCaller>> = {
  "an address": byAddress,
  "a user": () => "ada",
  "a user with a plan": () => ({ id: 7, plan: "pro" }),
  "nobody at first": nameInTurn(undefined, "ada"),
  "somebody else later": nameInTurn("ada", "bob"),
  nobody: () => undefined,
  skip: () => skip,
  "skip at first": nameInTurn(skip, "ada"),
  "an error": () => {
    throw new Error("no session");
  },
};

/** Every kind of limit at which a request holds nothing until its app asks what it holds. */
const LIMITS: Readonly<Record<string, (size: number) => LimitMap[string]>> = {
  "a rate": (size) => rate(size, minute),
  "a function for the size": (size) => rate(() => size, minute, { fallback: size }),
  "a plan": (size) => rate({ free: 1, pro: size }, minute),
  "a block": (size) => rate(size, minute, { block: { for: minute } }),
  "a quota": (size) => quota(size, Every.DAY),
  "a limit that only watches": (size) => rate(size, minute, { overLimit: OverLimit.LOG_ONLY }),
  "a cost": (size) => quota(size, Every.DAY, { counts: "tokens" }),
  "a cost by plan": (size) => rate({ free: 5, pro: size }, minute, { counts: "tokens" }),
};

/** What an app may say about the cost. */
const COSTS: Readonly<Record<string, () => unknown>> = {
  "a number": () => ({ tokens: 2 }),
  nothing: () => ({ tokens: 0 }),
  "more than there ever is": () => ({ tokens: 5000 }),
  "a text": () => ({ tokens: "many" }),
  "no cost": () => undefined,
  "an error": () => {
    throw new Error("no idea");
  },
};

interface AskedLimit {
  readonly kind: string;
  readonly caller: string;
}

/** What a limiter and its app do, beside what every random app does. */
interface WaysPlan {
  readonly app: Plan;
  readonly first: AskedLimit;
  /** Asked together with the first. */
  readonly also?: AskedLimit | undefined;
  /** Asked right before the handler. */
  readonly later?: AskedLimit | undefined;
  readonly size: number;
  readonly cost: string;
  /** What the app says about the cost whenever it asks what the request holds, one after the other. */
  readonly realCosts: readonly number[];
  readonly override?: { readonly says: Override; readonly fromMs: number } | undefined;
  /** Absent for `memory()`. */
  readonly storeTakesMs?: number | undefined;
  readonly storeIsAwayFromMs?: number | undefined;
  readonly headers: readonly HeaderStyle[];
  readonly runWhenCallerLeft: boolean;
  readonly isObserved: boolean;
  /** Where the app asks what the request holds. */
  readonly asksAt: readonly string[];
  /** Or some time after its handler has begun, from code that belongs to no hook. */
  readonly asksAfterMs?: number | undefined;
  readonly closes?: { readonly what: "limits" | "app"; readonly afterMs: number } | undefined;
}

function planWays(handler: string, leaves: boolean, random: Random): WaysPlan {
  const { chance, pick } = random;
  const pickLimit = (): AskedLimit => ({
    kind: chance(0.3) ? "a rate" : pick(Object.keys(LIMITS)),
    caller: chance(0.5) ? "an address" : pick(Object.keys(CALLERS)),
  });
  // The last one is longer than anybody waits for a store.
  const storeTakesMs = chance(0.5) ? undefined : pick([0, 30, 70, 600]);
  // A caller who leaves before the store answers gets the refusal of a closing app on the normal way alone.
  const mayClose = !(leaves && storeTakesMs);
  return {
    app: planApp(handler, leaves, random),
    first: pickLimit(),
    also: chance(0.3) ? pickLimit() : undefined,
    later: chance(0.3) ? pickLimit() : undefined,
    size: pick([0, 1, 2, 1000]),
    cost: chance(0.6) ? "a number" : pick(Object.keys(COSTS)),
    realCosts: chance(0.3) ? [] : [pick([0, 1, 7, 700]), pick([0, 1, 7, 700])],
    override: chance(0.15)
      ? { says: pick(Object.values(Override)), fromMs: pick([0, 10, 50]) }
      : undefined,
    storeTakesMs,
    storeIsAwayFromMs:
      storeTakesMs !== undefined && chance(0.25) ? pick([0, 10, 50, 110]) : undefined,
    headers: pick([
      [],
      [HeaderStyle.X_RATELIMIT],
      [HeaderStyle.DRAFT_12],
      Object.values(HeaderStyle),
    ]),
    runWhenCallerLeft: chance(0.3),
    isObserved: chance(0.6),
    asksAt: ["onRequest", "preHandler", "handler", "onSend", "onResponse"].filter(() =>
      chance(0.15),
    ),
    asksAfterMs: chance(0.5) ? pick([10, 30, 50, 110, 250]) : undefined,
    closes:
      mayClose && chance(0.15)
        ? { what: pick(["limits", "app"]), afterMs: pick([0, 40, 80]) }
        : undefined,
  };
}

/** Plays the plan on one way, and tells everything that anybody could notice, with the time. */
async function tellAll(plan: WaysPlan, connection: Connection, isAlwaysHeld: boolean) {
  const from = performance.now();
  const told: unknown[] = [];
  const tell = (what: string, about: unknown) =>
    void told.push({ at: isTimed(plan) ? performance.now() - from : 0, what, about });
  const observer: Observer = {
    decision: ({ storeMs, ...decision }) => tell("decision", decision),
    ended: ({ limits, heldMs }) => tell("ended", { limits, heldMs: isTimed(plan) ? heldMs : 0 }),
    notice: ({ error, ...notice }) => tell("notice", { ...notice, error: String(error) }),
  };
  const store = plan.storeTakesMs === undefined ? memory() : new SlowStore();
  const { first, also, later, override, storeIsAwayFromMs } = plan;
  const open = ({ kind }: AskedLimit, size: number) => {
    const limit = LIMITS[kind]?.(size) as LimitMap[string];
    return isAlwaysHeld ? holdAlways(limit) : limit;
  };
  const all = {
    first: open(first, plan.size),
    ...(also && { also: open(also, 5) }),
    ...(later && { later: open(later, 5) }),
  };
  const isOverridden = () => override && performance.now() - from >= override.fromMs;
  const { limits } = watchLimits(all, {
    store,
    log: ({ error, ...notice }: Notice) => tell("log", notice),
    observe: plan.isObserved ? [observer] : [],
    override: () => (isOverridden() ? override?.says : undefined),
  });
  const limiter = fastifyLimiter(limits, { headers: plan.headers });
  // A size of 1 is used up by now.
  const callers = [me, "ada", { id: 7, plan: "pro" }];
  const costs = [first, also, later].some((one) => one?.kind.startsWith("a cost"));
  const one = costs ? { cost: { tokens: 1 } } : {};
  for (const caller of callers) await limits.take({ first: caller } as never, one as never);
  if (store instanceof SlowStore) {
    store.answersAfterMs = plan.storeTakesMs ?? 0;
    const breakOff = () => Object.assign(store, { isAway: true });
    if (storeIsAwayFromMs !== undefined) setTimeout(breakOff, storeIsAwayFromMs);
  }
  /** What the store has counted for everybody whom the app may have named. */
  const countLeft = async () => {
    if (store instanceof SlowStore) Object.assign(store, { isAway: false, answersAfterMs: 0 });
    // Another process asks, since this one leaves a store alone for a while that was away.
    const reader =
      store instanceof SlowStore
        ? defineLimits(all, { store: { ...store }, log: () => undefined })
        : limits;
    const inspect = async (name: string, who: unknown) =>
      (await reader.inspect({ [name]: who } as never)) as unknown;
    return Promise.all(
      Object.keys(all).flatMap((name) => callers.map((caller) => inspect(name, caller))),
    );
  };

  const look = (place: string) => (request: FastifyRequest) => {
    if (plan.asksAt.includes(place)) ask(place, request);
  };
  const ask = (place: string, request: FastifyRequest, isWorkOver = false) => {
    const held = limiter.held(request);
    const signal = held?.signal as AbortSignal | undefined;
    const isAborted = isWorkOver ? "nothing is left to stop" : signal?.aborted;
    tell(`held in ${place}`, { limits: held?.limits, isAborted });
    const tokens = plan.realCosts[timesAsked++ % plan.realCosts.length];
    if (costs && tokens !== undefined) held?.setCost({ tokens });
    signal?.addEventListener("abort", () => tell(`aborted in ${place}`, String(signal.reason)));
  };
  let timesAsked = 0;
  let isAskedLater = false;
  let isWhole = true;
  let isWorkOver = () => false;
  const who = {
    first: CALLERS[first.caller],
    ...(also && { also: CALLERS[also.caller] }),
    ...(later && { later: beforeHandler(CALLERS[later.caller] as NameCaller) }),
  };
  const played = await play(
    plan.app,
    connection,
    async (app: FastifyInstance) => {
      await app.register(limiter, who as never);
      for (const place of ["onRequest", "preHandler", "onSend", "onResponse"] as const)
        app.addHook(place as "onRequest", (request, { raw }, ...rest) => {
          if (place === "onSend") isWhole = typeof rest[0] !== "object" || Buffer.isBuffer(rest[0]);
          // Whether the caller had left before the end of a whole answer, only the normal way knows.
          isWorkOver = () => raw.writableEnded && isWhole;
          look(place)(request);
          (rest.at(-1) as () => void)();
        });
    },
    {
      inHandler: (request) => {
        look("handler")(request);
        const { asksAfterMs } = plan;
        if (asksAfterMs !== undefined && !isAskedLater)
          setTimeout(() => ask("a timer", request, isWorkOver()), asksAfterMs);
        isAskedLater = true;
      },
      mark: limiter.route({}, {
        runWhenCallerLeft: plan.runWhenCallerLeft,
        ...(costs && { cost: COSTS[plan.cost] }),
      } as never),
      whenSaid: (event) => tell("app", event),
    },
  );
  return { ...played, told, limits, countLeft };
}

/**
 * Who leaves while a store takes its time is told so when it has answered, and on the normal way at once. The same holds
 * for an app that closes.
 */
function isTimed({ storeTakesMs = 0, app, closes }: WaysPlan): boolean {
  return storeTakesMs === 0 || (app.leavesAfterMs === undefined && closes === undefined);
}

/** Plays the plan to its end. The ways take turns, since two apps on one clock would get into each other's way. */
async function playAlone(plan: WaysPlan, connection: Connection, isAlwaysHeld: boolean) {
  // Some counts begin anew at certain times, so each begins with a day.
  await pass(DAY - (performance.now() % DAY));
  const played = await tellAll(plan, connection, isAlwaysHeld);
  const { app, sent, endBody, limits, countLeft } = played;
  // Time stands still as long as the connection is at work, or else the times would differ by chance.
  const settleAll = async () => {
    await settle();
    await until(() => !played.isSending());
    await settle();
  };
  const due: (() => Promise<unknown>)[] = [];
  const doAt = (ms: number | undefined, act: () => Promise<unknown>) => {
    if (ms !== undefined) setTimeout(() => due.push(act), ms);
  };
  let closing: Promise<unknown> | undefined;
  doAt(plan.app.leavesAfterMs, sent.leave);
  doAt(plan.app.body === "slow" ? BODY_ENDS_AFTER_MS : undefined, endBody);
  doAt(plan.closes?.afterMs, async () => {
    closing = plan.closes?.what === "app" ? app.close() : limits.close({ within: { seconds: 20 } });
  });
  let isDone = false;
  setTimeout(() => {
    isDone = true;
  }, TIME_MS);
  await settleAll();
  while (!isDone) {
    await passToNext();
    await settleAll();
    for (const act of due.splice(0)) await act();
    await settleAll();
  }
  // By now, whatever nobody could see end was given up.
  await pass(31 * SECOND);
  await settle();
  const closingLimits = limits.close({ within: { seconds: 20 } });
  let [isOpen, isHeld] = [true, true];
  void (closing ?? closingLimits).then(() => {
    isOpen = false;
  });
  void closingLimits.then(() => {
    isHeld = false;
  });
  await pass(SECOND);
  // An app closes after its connections, and those end in real time.
  const isOver = waitAtMost(100);
  await until(() => !isOpen || isOver());
  played.told.push({ isOpen, isHeld, left: await countLeft() });
  await pass(20 * SECOND);
  await played.answer;
  // Before Node 24, an app over HTTP/2 closes only when its callers have gone.
  await played.stop();
  await Promise.all([closing, closingLimits]);
  return listAll(played);
}

async function compare(plan: WaysPlan, connection: Connection) {
  const onTheShortWay = await playAlone(plan, connection, false);
  const onTheNormalWay = await playAlone(plan, connection, true);
  return {
    onlyOnTheShortWay: onTheShortWay.filter((one) => !onTheNormalWay.includes(one)),
    onlyOnTheNormalWay: onTheNormalWay.filter((one) => !onTheShortWay.includes(one)),
    differInNumber: onTheShortWay.length !== onTheNormalWay.length,
  };
}

/** These differ between two requests on the same way too: the clock of Node, and seconds that are spread at random. */
const DIFFERS_ALWAYS = { date: undefined, "retry-after": undefined };

/** What happens in the same moment has no order that anybody could rely on, so the time is a part of each line. */
async function listAll({ answer, told, countTaken }: Awaited<ReturnType<typeof tellAll>>) {
  const { text, headers } = await answer;
  const all = [
    { text, headers: { ...headers, ...DIFFERS_ALWAYS } },
    { taken: countTaken() },
    ...told,
  ];
  const isSymbol = (value: unknown) => typeof value === "symbol";
  return all.map((one) =>
    JSON.stringify(one, (_key, value) => (isSymbol(value) ? String(value) : value)),
  );
}

describeEachConnection("random apps over $protocol with $version", (connection) => {
  it.each(
    Object.keys(HANDLERS).flatMap((handler, index) => [
      { handler, index, caller: "stays" },
      { handler, index, caller: "leaves" },
    ]),
  )(
    "whose handler $handler and whose caller $caller look the same on both ways past the limits",
    async ({ handler, index, caller }) => {
      for (let seed = FIRST; seed < FIRST + APPS_IN_ONE_TEST; seed++) {
        const plan = planWays(handler, caller === "leaves", randomFrom(seed * 100 + index));
        if (connection.answersTwice && mayEndDuringAnswer(plan.app)) continue;
        const differences = await compare(plan, connection);
        const none = { onlyOnTheShortWay: [], onlyOnTheNormalWay: [], differInNumber: false };
        expect({ seed, plan, ...differences }).toEqual({ seed, plan, ...none });
      }
    },
  );
});
