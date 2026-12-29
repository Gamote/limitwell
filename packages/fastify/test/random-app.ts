import type { IncomingMessage } from "node:http";
import type { Http2ServerRequest } from "node:http2";
import type { FastifyInstance, FastifyRequest, RouteHandler } from "fastify";
import { until } from "./moved-time.ts";
import { HANDLERS, makeHook, type Plan, SLOW_MS, sleep } from "./random-plan.ts";
import { type Connection, TestApp } from "./test-app.ts";

/** What a test adds to the app of a plan. */
interface Additions {
  /** Called when the handler begins, and after each step of its work. */
  readonly inHandler?: (request: FastifyRequest) => void;
  /** The mark of the route. */
  readonly mark?: object;
  /** Called with each thing that the app does. */
  readonly whenSaid?: (what: string) => void;
}

/** Plays the plan once, and tells everything that somebody could notice. */
export async function play(
  plan: Plan,
  connection: Connection,
  addLimiter?: (app: FastifyInstance) => unknown,
  { inHandler, mark = {}, whenSaid }: Additions = {},
) {
  const events: string[] = [];
  const add = (event: string) => {
    events.push(event);
    whenSaid?.(event);
  };
  const sayFrom = (place: string) => (what: string) => add(`${place} ${what}`);
  const app = new TestApp(connection);
  let hasWholeBody = () => false;
  let isSending = () => false;
  app.app.addHook("onRequest", async (request, reply) => {
    const raw = request.raw as IncomingMessage | Http2ServerRequest;
    // After an answer nobody reads the rest.
    hasWholeBody = () =>
      reply.raw.writableEnded ||
      ("stream" in raw ? raw.stream.state.remoteClose === 1 : raw.complete);
    let hasEnded = false;
    for (const end of ["finish", "close"]) reply.raw.once(end, () => (hasEnded = true));
    isSending = () => reply.raw.writableEnded && !hasEnded;
  });
  const endBody = async () => {
    if (plan.body !== "none") sent.body.end("1}");
    await until(hasWholeBody);
  };
  const { above, below, ofRoute } = plan;
  if (above) app.app.addHook(above.at as "onRequest", makeHook(above, sayFrom("above")));
  await addLimiter?.(app.app);
  if (below) app.app.addHook(below.at as "onRequest", makeHook(below, sayFrom("below")));
  let taken = 0;
  app.app.addHook(plan.takesAt as "onRequest", async () => {
    taken += 1;
  });
  // At once, not with a promise: while a hook behind the answer waits, an older Fastify may answer twice.
  app.app.addHook("onSend", (_request, _reply, _payload, done) => {
    taken = 0;
    done();
  });
  app.app.addHook("onResponse", async (_request, { statusCode }) => {
    add(`answered ${statusCode}`);
  });
  const say = sayFrom("handler");
  let stepsRunning = 0;
  let handled: FastifyRequest | undefined;
  const handler = HANDLERS[plan.handler]?.(say, async () => {
    stepsRunning += 1;
    await sleep(SLOW_MS);
    stepsRunning -= 1;
    if (handled !== undefined) inHandler?.(handled);
  }) as RouteHandler;
  app.app.route({
    method: ["GET", "POST"],
    url: "/",
    ...mark,
    ...(ofRoute && { [ofRoute.at]: makeHook(ofRoute, sayFrom("ofRoute")) }),
    handler(request, reply) {
      say("begins");
      handled = request;
      inHandler?.(request);
      return handler.call(this, request, reply);
    },
  });
  await app.listen();
  const sent = await app.send(
    "/",
    plan.body === "none" ? {} : { method: "POST", type: "application/json" },
  );
  if (plan.body !== "none") sent.body.write('{"a":');
  if (plan.body !== "slow") await endBody();
  const answer =
    plan.leavesAfterMs === undefined
      ? sent.read().then(
          ({ status, body, headers }) => ({ text: `${status} ${body}`, headers }),
          () => ({ text: "broke off", headers: {} }),
        )
      : { text: "left", headers: {} };
  return {
    app: app.app,
    stop: () => app.stop(),
    sent,
    endBody,
    answer,
    events,
    /** The end of the answer is on its way to the connection, which takes as long as the computer needs. */
    isSending: () => isSending(),
    countTaken: () => taken,
    isWorking: () => stepsRunning > 0,
  };
}
