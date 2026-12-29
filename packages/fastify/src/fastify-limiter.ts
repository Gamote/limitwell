import {
  checkCallers,
  checkOptions,
  findAdapter,
  findUnusedLimits,
  type Limiter,
  type Mark,
  OpenApp,
  RequestField,
  RouteLimits,
  readMark,
  refuseSameNames,
} from "@limitwell/http";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  type HasFailures,
  LimitError,
  type LimitMap,
  type Limits,
  NoConnection,
  type Notice,
  NoticeCode,
} from "limitwell";
import type { Adapter } from "limitwell/adapter";
import { lookAtTrust } from "./callers/every-proxy.js";
import type { FastifyLimiter } from "./limiter.js";
import type { FastifyLimiterOptions } from "./options.js";
import { addHooks, type LimitedRequests } from "./requests/hooks.js";
import { onFastify } from "./requests/on-fastify.js";
import { noticeSpread, putOnRoute, type RouteMark } from "./routes/marks.js";
import { enterScope, findScope, listAdapters, type Scope } from "./routes/scope.js";
import { type AppCalled, UnseenMarks } from "./routes/unseen-marks.js";

const NAME = "@limitwell/fastify";

/** Fastify reads these beside the limits in `register`. */
const NAMES_OF_FASTIFY = ["prefix", "logLevel", "logSerializers"];

/**
 * Puts your limits in front of the routes of a Fastify app. The limiter is a plugin, which asks before each request,
 * refuses with an answer when there is no room, and gives back what the request held once its answer is out and its
 * handler has ended, also when the caller left first.
 *
 * It limits the scope it is registered in and every scope inside. Register it with `await` and above the routes: only
 * then can it see when a handler ends. Routes that must never be refused, such as webhooks, go into a scope of their
 * own, or carry `limiter.skip`.
 *
 * ```ts
 * const limits = defineLimits({ perAddress: rate(100, { minutes: 1 }) });
 * const limiter = fastifyLimiter(limits);
 * await app.register(limiter, { perAddress: (request) => addressKey(request.ip) });
 * ```
 */
export function fastifyLimiter<const L extends LimitMap>(
  limits: Limits<L>,
  ...[options]: HasFailures<L, keyof L> extends true
    ? [options: FastifyLimiterOptions<L>]
    : [options?: FastifyLimiterOptions<L>]
): FastifyLimiter<L> {
  return createPlugin(
    findAdapter(limits, "fastifyLimiter"),
    options,
  ) as unknown as FastifyLimiter<L>;
}

function createPlugin(adapter: Adapter, given: unknown) {
  const options = checkOptions(adapter, given, "fastifyLimiter", onFastify.advice);
  refuseNamesOfFastify(adapter);
  const limiter: Limiter = { adapter, options, framework: onFastify };
  const requests: LimitedRequests = new RequestField("limitwell.request");
  const unseen = new UnseenMarks(adapter);
  const unused = findUnusedLimits(adapter);

  async function plugin(app: FastifyInstance, registered: Readonly<Record<string, unknown>>) {
    const outer = findScope(app, adapter);
    if (outer !== undefined && outer.plugin !== plugin)
      throw new LimitError(
        "These limits are registered already, by another fastifyLimiter(). Make one limiter of them, and register it again for a scope inside",
      );
    const named = checkCallers(adapter, readCallers(registered), "limiter.route");
    const callers = { ...outer?.callers, ...named };
    unused.addNamed(callers);
    const openApp = outer?.app ?? new OpenApp();
    const otherRoutes = new RouteLimits(adapter, callers);
    const { showsEveryLimit } = options;
    const scope: Scope = {
      plugin,
      app: openApp,
      showsEveryLimit,
      callers,
      otherRoutes,
      outer,
      outermost: outer?.outermost ?? app,
      firstRoute: undefined,
    };
    enterScope(app, adapter, scope);
    if (outer === undefined) connect(app, openApp);
    // Behind the hook that looks which scopes have routes.
    app.addHook("onReady", (done) => {
      // Of several registrations at one scope, the last one says what holds there.
      if (findScope(app, adapter) === scope) refuseLateLimits(app, adapter, scope);
      if (scope.firstRoute === undefined && !isOutermost(app))
        reportNoRoutes(adapter, Object.keys(named));
      // Fastify names no route from before the limiter, and each of them has to pass the limits all the same.
      const rest = isOutermost(app) ? "everything else" : "other routes in the limiter's scope";
      if (outer === undefined) findScope(app, adapter)?.otherRoutes.tell(rest);
      done();
    });
  }

  /** Once for an app. The hooks of an outer scope run in every scope inside too. */
  function connect(app: FastifyInstance, openApp: OpenApp): void {
    const checkNames = () => {
      if (!options.showsEveryLimit) return;
      const shown = listAdapters(app).filter((other) => findScope(app, other)?.showsEveryLimit);
      refuseSameNames(shown);
    };
    checkNames();
    unseen.lookIn(app);
    lookAtTrust(app);
    let forget: (() => void) | undefined;
    app.addHook("onReady", (done) => {
      // By now another limiter may stand around this one.
      checkNames();
      forget = unused.tellLater();
      done();
    });
    app.addHook("onClose", (_app, done) => {
      forget?.();
      done();
    });
    addHooks(app, limiter, requests, openApp);
    if (hasLogger(app)) adapter.useLog((notice) => writeToLog(app, notice));
  }

  const mark = (content: Mark, madeBy: AppCalled) => {
    const made: RouteMark = { ...content, wasSeen: false };
    unused.addNamed(made.callers);
    unseen.watch(made, madeBy);
    return putOnRoute(made);
  };

  function route(who: Readonly<Record<string, unknown>>, options?: unknown) {
    return mark(readMark(adapter, who, options, "limiter.route"), route);
  }

  function skip() {
    return mark({ adapter, callers: {}, isSkipped: true }, skip);
  }

  const held = (request: FastifyRequest) => requests.get(request)?.describeHeld();

  noticeSpread(route);
  Object.assign(plugin, { route, held }, FOR_FASTIFY);
  return Object.defineProperty(plugin, "skip", { get: skip });
}

/** How `fastify-plugin` marks a plugin that belongs to the scope it is registered in, and says which Fastify it needs. */
const FOR_FASTIFY = {
  [Symbol.for("skip-override")]: true,
  [Symbol.for("fastify.display-name")]: NAME,
  [Symbol.for("plugin-meta")]: { name: NAME, fastify: "5.x" },
};

function refuseNamesOfFastify(adapter: Adapter): void {
  const taken = NAMES_OF_FASTIFY.find((name) => adapter.kinds.has(name));
  if (taken !== undefined)
    throw new LimitError(
      `A limit can't be called "${taken}" here, since Fastify reads \`${taken}\` in \`register\` as an option of its own. Give it another name`,
    );
}

/** What was registered. Fastify ignores options of its own there, for a plugin that belongs to the scope around it. */
function readCallers(registered: Readonly<Record<string, unknown>>) {
  const { prefix, logLevel, logSerializers, ...callers } = registered;
  const own = Object.entries({ prefix, logLevel, logSerializers });
  const [ignored] = own.find(([, value]) => value !== undefined) ?? [];
  if (ignored !== undefined)
    throw new LimitError(
      `\`${ignored}\` does nothing here: the limiter holds for the whole scope that it is registered in. Register it inside of a scope that has this ${ignored}`,
    );
  return callers;
}

/**
 * A limit that comes around a scope only after the scope has registered the limiter doesn't hold there, or counts twice.
 * Without any limit both only look for the marks of single routes, and that does no harm.
 */
function refuseLateLimits(
  app: FastifyInstance,
  adapter: Adapter,
  { callers, outermost, firstRoute }: Scope,
): void {
  const around = findScope(Object.getPrototypeOf(app), adapter)?.callers ?? {};
  const isMissing = Object.keys(around).some((name) => !Object.hasOwn(callers, name));
  const isTwice = findScope(Object.getPrototypeOf(outermost), adapter) !== undefined;
  if (!isMissing && !(isTwice && Object.keys(callers).length > 0)) return;
  const name = firstRoute === undefined ? `"${app.pluginName.slice(0, 200)}"` : `of ${firstRoute}`;
  throw new LimitError(
    `Move \`await app.register(limiter)\` above the scope ${name}, which registers the same limits. Whatever is registered below that scope would count twice there, or not hold at all`,
  );
}

/** Fastify names a scope after the plugins in it, and the outermost one after itself. */
function isOutermost({ pluginName }: FastifyInstance): boolean {
  return pluginName.split(" -> ")[0] === "fastify";
}

function reportNoRoutes(adapter: Adapter, named: readonly string[]): void {
  for (const limit of named)
    adapter.notice({
      code: NoticeCode.NOT_USED,
      limit,
      message:
        "it was registered in a scope to which no route was added below it. A file that is registered as a plugin has a scope of its own: wrap it in fastify-plugin, or register the limits where the routes are",
    });
}

/**
 * Fastify writes an error out only under `err`, with the line of the app that threw it. Nothing threw when a connection is
 * lost: the trace would lead into Limitwell and the client of the store, and the message says why already. Nor does an
 * error belong in a log that repeats an address with its password, as those of `fetch` and `new URL` do.
 */
function writeToLog({ log }: FastifyInstance, { message, error, ...about }: Notice): void {
  const isLost = error instanceof NoConnection;
  const hasTrace = error !== undefined && !isLost && !mayHoldPassword(error);
  log.warn({ limitwell: about, ...(hasTrace ? { err: error } : {}) }, message);
}

/** Does an address with an `@` stand anywhere in it, also in its fields and causes? */
function mayHoldPassword(error: unknown): boolean {
  // An `import` would make Node load about ten more of its own modules at the start of every app.
  const { inspect } = process.getBuiltinModule("node:util");
  const words = inspect(error, { depth: 10 }).split(/\s/);
  return words.some((word) => {
    // Not the `file:///` of a trace.
    const from = word.search(/(?<!\/)\/\/(?!\/)/);
    return from !== -1 && word.includes("@", from);
  });
}

/** Without one, the log of Fastify has no level, and all its functions are the same one, which does nothing. */
function hasLogger({ log }: FastifyInstance): boolean {
  return log.level !== undefined || log.warn !== log.info;
}
