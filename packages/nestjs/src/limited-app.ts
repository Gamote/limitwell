import {
  belongsInLog,
  type Callers,
  type Limiter,
  OpenApp,
  type RequestField,
  type UnusedLimits,
} from "@limitwell/http";
import {
  type CanActivate,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type { HttpAdapterHost, ModulesContainer } from "@nestjs/core";
import { type Notice, NoticeCode } from "limitwell";
import { AskOnArrival } from "./ask-on-arrival.js";
import { areFieldsGuarded } from "./graphql/field-guards.js";
import { linkReplies } from "./graphql/sent-query.js";
import type { BehindEverything } from "./requests/behind-everything.js";
import type { LimitedCall } from "./requests/limited-call.js";
import { describeNest } from "./requests/on-nest.js";
import { type KnownRoute, KnownRoutes } from "./routes/known-routes.js";
import { type ListedMethod, listMadeMethods, listMethods } from "./routes/list-methods.js";
import { findMarks, Use } from "./routes/marks.js";

/** One app with its limits, from its start until it closes. A process may have several with the same ones. */
export class LimitedApp implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  readonly guard: CanActivate;
  readonly #limiter: Omit<Limiter, "framework">;
  readonly #unused: UnusedLimits;
  readonly #modules: ModulesContainer;
  readonly #adapterHost: HttpAdapterHost;
  readonly #behindEverything: BehindEverything;
  #methods: readonly ListedMethod[];
  readonly #routes: KnownRoutes;
  readonly #app = new OpenApp();
  #forget: (() => void) | undefined;

  constructor(
    { limiter, unused, calls, behindEverything }: Shared,
    everywhere: Callers,
    modules: ModulesContainer,
    adapterHost: HttpAdapterHost,
  ) {
    this.#limiter = limiter;
    this.#unused = unused;
    this.#modules = modules;
    this.#adapterHost = adapterHost;
    this.#routes = new KnownRoutes(limiter, everywhere, describeNest);
    this.guard = new AskOnArrival(this.#routes, calls, this.#app);
    this.#behindEverything = behindEverything;
    this.#methods = listMethods(modules);
    // Now, since NestJS reads what stands at a method before it tells anybody that the app starts.
    this.#standBehind(this.#list());
  }

  /** NestJS tells a global module first, and the module of GraphQL reads what stands at a resolver when it is told. */
  onModuleInit(): void {
    const known = new Set(this.#methods.map(({ host }) => host));
    const made = listMadeMethods(this.#modules).filter(({ host }) => !known.has(host));
    this.#methods = [...this.#methods, ...made];
    const all = this.#list();
    this.#standBehind(all.filter(({ host }) => !known.has(host)));
    if (all.some(({ route }) => route.use === Use.OPERATION || route.use === Use.FIELD))
      linkReplies(this.#adapterHost);
  }

  onApplicationBootstrap(): void {
    const log = new Logger("LimiterModule");
    this.#limiter.adapter.useLog((notice) => writeToLog(log, notice));
    this.#forget = this.#unused.tellLater();
    for (const { route } of this.#list()) if (route.use !== undefined) route.tell();
    this.#reportMarksForNothing();
    if (!areFieldsGuarded(this.#modules)) this.#reportUnguardedFields();
  }

  onModuleDestroy(): void {
    this.#forget?.();
    this.#app.close();
  }

  #standBehind(all: readonly KnownMethod[]): void {
    for (const { route, ...listed } of all)
      if (route.use !== undefined) this.#behindEverything.putAt(listed, route);
  }

  #list(): readonly KnownMethod[] {
    return this.#methods.map((listed) => ({
      ...listed,
      route: this.#routes.findOf(listed.method, listed.host),
    }));
  }

  #reportUnguardedFields(): void {
    for (const { host, name, route } of this.#list())
      if (route.use === Use.FIELD && !route.isFree)
        this.#limiter.adapter.notice({
          code: NoticeCode.NOT_USED,
          route: `${host.name}.${name}`,
          message:
            'NestJS asks no guards for a field of a type, so @Limit() doesn\'t limit it. Write `fieldResolverEnhancers: ["guards", "interceptors"]` in GraphQLModule.forRoot()',
        });
  }

  /** A mark at a timed job, a message or an event of a WebSocket. */
  #reportMarksForNothing(): void {
    const { adapter } = this.#limiter;
    const isMarked = (place: object) =>
      findMarks(place).some((mark) => mark.adapter === adapter && !mark.isSkipped);
    const all = this.#list();
    const answering = new Set(
      all.filter(({ route }) => route.use !== undefined).map(({ host }) => host),
    );
    const places = all
      .filter(({ route }) => route.use === undefined)
      .flatMap(({ host, name, method }) => {
        if (isMarked(method)) return [`${host.name}.${name}`];
        return isMarked(host) && !answering.has(host) ? [host.name] : [];
      });
    for (const route of new Set(places))
      adapter.notice({
        code: NoticeCode.NOT_USED,
        route,
        message:
          "@Limit() limits only web requests and GraphQL, and this answers neither. Write `await limits.run({ ... }, () => ...)` in it",
      });
  }
}

interface KnownMethod extends ListedMethod {
  readonly route: KnownRoute;
}

/** What all apps with the same limiter share. */
export interface Shared {
  readonly limiter: Omit<Limiter, "framework">;
  readonly unused: UnusedLimits;
  readonly calls: RequestField<LimitedCall>;
  readonly behindEverything: BehindEverything;
}

function writeToLog(log: Logger, { message, error, count }: Notice): void {
  const line = count > 1 ? `${message} (${count} times since the last line)` : message;
  if (belongsInLog(error)) log.warn(line, error);
  else log.warn(line);
}
