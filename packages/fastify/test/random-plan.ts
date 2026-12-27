import { PassThrough, pipeline, Readable } from "node:stream";
import { ReadableStream } from "node:stream/web";
import type { FastifyReply, RouteHandler } from "fastify";
import type { Random } from "./random-from.ts";

/** Time stands still between two of these. */
export const STEP_MS = 20;
export const SLOW_MS = 80;

/** Writes down what an app does, step by step. */
export type Say = (what: string) => void;
/** Work that takes a while, and that somebody else can see running. */
export type Step = () => Promise<void>;
type Hook = (...all: unknown[]) => unknown;

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const refusal = (message: string) => Object.assign(new Error(message), { statusCode: 401 });
const replyOf = (all: readonly unknown[]) => all[1] as FastifyReply;
const doneOf = (all: readonly unknown[]) => all.at(-1) as (error?: Error) => void;

/** What a hook can do that lets the request go on, or fails. */
const PASSING: Readonly<Record<string, (say: Say) => Hook>> = {
  passes: (say) => async () => say("passes"),
  "passes slowly": (say) => async () => {
    await sleep(SLOW_MS);
    say("passes");
  },
  "calls back":
    (say) =>
    (...all) => {
      say("passes");
      doneOf(all)();
    },
  throws: (say) => async () => {
    say("refuses");
    throw refusal("hook");
  },
  "calls back with an error":
    (say) =>
    (...all) => {
      say("refuses");
      doneOf(all)(refusal("hook"));
    },
};

/** Fastify forbids a hook for errors to answer, and drops what it throws. */
const CALM = ["passes", "calls back"];

/** What only a hook before the answer can do. */
const ANSWERING: typeof PASSING = {
  answers:
    (say) =>
    async (...all) => {
      say("refuses");
      return replyOf(all).code(401).send({ from: "hook" });
    },
  "answers slowly":
    (say) =>
    async (...all) => {
      await sleep(SLOW_MS);
      say("refuses");
      return replyOf(all).code(401).send({ from: "hook" });
    },
  "answers without a promise":
    (say) =>
    (...all) => {
      say("refuses");
      replyOf(all).code(401).send({ from: "hook" });
    },
};

/** What only a hook that is given the answer can do. */
const REPLACING: typeof PASSING = {
  "sends something else": (say) => async () => {
    say("passes");
    return "something else";
  },
};

const pieces = (count: number, fault?: Error) => {
  let sent = 0;
  return new Readable({
    read() {
      setTimeout(() => {
        if (sent++ < count) this.push("piece ");
        else if (fault === undefined) this.push(null);
        else this.destroy(fault);
      }, STEP_MS / 2);
    },
  });
};

/** The pages of an export, each from work of its own. */
async function* rows(step: Step) {
  yield "head ";
  for (let page = 0; page < 3; page++) {
    await step();
    yield "page ";
  }
}

/**
 * Works before anybody reads it, and says that it is cancelled while its source is still at work, as `Readable.toWeb`
 * does. That one throws an error in some versions of Node which nobody can catch: https://github.com/nodejs/node/pull/62773
 */
function webRows(step: Step): ReadableStream {
  const source = rows(step);
  return new ReadableStream(
    {
      async pull(controller) {
        const { done, value } = await source.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: () => void source.return(),
    },
    { highWaterMark: 2 },
  );
}

const VISIBLE_WORK: Readonly<Record<string, (say: Say, step: Step) => RouteHandler>> = {
  "returns a value": () => async () => ({ ok: true }),
  "returns a value slowly": (say, step) => async () => {
    await step();
    say("has worked");
    return { ok: true };
  },
  "returns a query that is sent when somebody waits for it": (say, step) => () => ({
    // biome-ignore lint/suspicious/noThenProperty: whatever has it can be awaited, also without being a promise
    then(goOn: (value: unknown) => void) {
      say("sends the query");
      void step().then(() => goOn({ ok: true }));
    },
  }),
  "sets the status": (say, step) => async (_request, reply) => {
    await step();
    say("refuses");
    reply.code(401);
    return { ok: false };
  },
  "returns what it sends": (say, step) => async (_request, reply) => {
    await step();
    say("refuses");
    return reply.code(401).send({ ok: false });
  },
  "awaits what it sends": (say) => async (_request, reply) => {
    await reply.send({ ok: true });
    say("goes on");
  },
  "works on after sending": (say, step) => async (_request, reply) => {
    reply.send({ ok: true });
    await step();
    say("has worked");
  },
  "sends without a promise": () => (_request, reply) => void reply.send({ ok: true }),
  "sends later without a promise": (say) => (_request, reply) =>
    void setTimeout(() => {
      say("sends at last");
      reply.send({ ok: true });
    }, SLOW_MS),
  "returns the reply and sends later": (say) => async (_request, reply) => {
    setTimeout(() => {
      say("refuses");
      reply.code(401).send({ ok: false });
    }, SLOW_MS);
    return reply;
  },
  "awaits an answer without a body": (say) => async (_request, reply) => {
    setTimeout(() => {
      say("sends at last");
      reply.code(204).send();
    }, SLOW_MS);
    await reply;
  },
  throws: (say, step) => async () => {
    await step();
    say("refuses");
    throw refusal("handler");
  },
  "throws at once": (say) => () => {
    say("refuses");
    throw refusal("handler");
  },
  "returns an error": (say) => async () => {
    say("refuses");
    return refusal("handler");
  },
  "sends a stream": () => async (_request, reply) => reply.send(pieces(8)),
  "awaits a stream": (say) => async (_request, reply) => {
    await reply.send(pieces(8));
    say("goes on");
  },
  "sends a stream that breaks": () => async (_request, reply) =>
    reply.send(pieces(3, new Error("broke"))),
  "sends a stream whose pages take work": (_say, step) => async (_request, reply) =>
    reply.send(Readable.from(rows(step))),
  "joins two streams": (_say, step) => async (_request, reply) =>
    reply.send(pipeline(Readable.from(rows(step)), new PassThrough(), () => undefined)),
  "joins a stream with an answer it took over": (_say, step) => async (_request, reply) => {
    reply.hijack();
    pipeline(Readable.from(rows(step)), reply.raw, () => undefined);
  },
  "takes the answer over": () => async (_request, reply) => {
    reply.hijack();
    setTimeout(() => reply.raw.end("raw"), SLOW_MS);
  },
};

/** Nobody can see when the work behind these has ended that their callers left. */
const HIDDEN_WORK: typeof VISIBLE_WORK = {
  "pipes one stream into another": (_say, step) => async (_request, reply) =>
    reply.send(Readable.from(rows(step)).pipe(new PassThrough())),
  "sends a web stream": (_say, step) => async (_request, reply) => reply.send(webRows(step)),
  "returns a `Response`": (_say, step) => async () => new Response(webRows(step)),
};

export const HANDLERS: typeof VISIBLE_WORK = { ...VISIBLE_WORK, ...HIDDEN_WORK };

const BEFORE_ANSWER = ["onRequest", "preParsing", "preValidation", "preHandler"] as const;
export const BEHIND_ANSWER = ["preSerialization", "onSend", "onError"] as const;

interface PlannedHook {
  readonly at: string;
  readonly does: string;
}

/** An app with one route, and one request to it. */
export interface Plan {
  readonly above?: PlannedHook | undefined;
  readonly below?: PlannedHook | undefined;
  readonly ofRoute?: PlannedHook | undefined;
  /** Where a hook takes something, such as a database client, which a hook behind the answer gives back. */
  readonly takesAt: string;
  readonly handler: string;
  readonly isLate: boolean;
  readonly hasTwoLimiters: boolean;
  readonly body: "none" | "whole" | "slow";
  readonly leavesAfterMs?: number | undefined;
}

/** With this handler. Everything else is drawn. */
export function planApp(handler: string, leaves: boolean, { chance, pick }: Random): Plan {
  const planHook = (): PlannedHook | undefined => {
    if (chance(0.45)) return undefined;
    const at = pick([...BEFORE_ANSWER, ...BEHIND_ANSWER]);
    const more = at === "onSend" ? REPLACING : at === "preSerialization" ? {} : ANSWERING;
    if (at !== "onError") return { at, does: pick(Object.keys({ ...PASSING, ...more })) };
    // Without the library too, the process ends when this handler does while such a hook is at work.
    const isLeftAlone = handler === "works on after sending";
    return { at, does: pick(isLeftAlone ? CALM : [...CALM, "passes slowly"]) };
  };
  const body = leaves ? pick(["none", "whole"]) : pick(["none", "whole", "none", "whole", "slow"]);
  return {
    above: planHook(),
    below: planHook(),
    ofRoute: planHook(),
    takesAt: pick(BEFORE_ANSWER),
    handler,
    isLate: chance(0.3),
    hasTwoLimiters: chance(0.3),
    body,
    leavesAfterMs: leaves ? pick([0, 20, 60, 100, 140]) : undefined,
  };
}

/** Can its caller leave, or its handler end, while a hook behind the answer is busy? */
export function mayEndDuringAnswer(plan: Plan): boolean {
  if (plan.leavesAfterMs !== undefined) return findBehindAnswer(plan).length > 0;
  return isAnswerSlow(plan) && plan.handler === "works on after sending";
}

/** Can nobody see when the work behind its answer ends, or is that a stream which Fastify leaves open? */
export function mayEndUnseen(plan: Plan): boolean {
  if (plan.handler in HIDDEN_WORK) return true;
  const isNeverSent = [plan.above, plan.below, plan.ofRoute].some(
    (hook) =>
      hook?.at === "onSend" &&
      ["throws", "calls back with an error", "sends something else"].includes(hook.does),
  );
  return isNeverSent && plan.handler.includes("stream");
}

function isAnswerSlow(plan: Plan): boolean {
  return findBehindAnswer(plan).some((hook) => hook?.does === "passes slowly");
}

function findBehindAnswer({ above, below, ofRoute }: Plan) {
  return [above, below, ofRoute].filter((hook) => BEHIND_ANSWER.some((at) => at === hook?.at));
}

export const makeHook = ({ does }: PlannedHook, say: Say) =>
  (PASSING[does] ?? ANSWERING[does] ?? REPLACING[does])?.(say) as never;
