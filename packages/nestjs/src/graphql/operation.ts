import { holdsPlace, type OpenApp } from "@limitwell/http";
import { HttpStatus } from "@nestjs/common";
import { type MayRun, makeCallerLeftException } from "../requests/on-nest.js";
import type { KnownRoute } from "../routes/known-routes.js";
import type { FieldCall } from "./field-call.js";
import { Part } from "./part.js";
import type { SentQuery } from "./sent-query.js";

/** Over a WebSocket nobody tells when a guard has refused a field. After so long, its guards have. */
const GUARDS_MAY_TAKE_MS = 30_000;

/** One query, mutation or subscription, with all of its fields. Over a WebSocket, one for their attempts and one for the rest. */
export class Operation {
  readonly #sent: SentQuery;
  readonly #app: OpenApp;
  readonly #isGoingOn: boolean;
  readonly #fields = new Set<FieldCall>();
  readonly #ended = Promise.withResolvers<void>();
  /** What its fields pass together, by the name of each limit. */
  readonly #shared = new Map<string, Part>();
  readonly #begun = new Set<Part>();
  /** Fields that have arrived over a WebSocket, and whose guards haven't let them in yet. */
  readonly #expected = new Map<FieldCall, NodeJS.Timeout | undefined>();
  #running = 0;
  #isOver = false;

  /** `isGoingOn` says that its limits have counted it already, before it paused. */
  constructor(sent: SentQuery, app: OpenApp, isGoingOn: boolean) {
    this.#sent = sent;
    this.#app = app;
    this.#isGoingOn = isGoingOn;
    sent.answer?.exchange.onChange(() => this.#look());
  }

  get isOver(): boolean {
    return this.#isOver;
  }

  /** Answers with those of `route` that the field has to pass together with others. */
  add(field: FieldCall, route: KnownRoute): readonly Part[] {
    if (this.#sent.isNextInTurn)
      for (const before of this.#fields) {
        this.forgo(before);
        before.finish(this);
      }
    this.#fields.add(field);
    const missing = route.shared.filter((name) => !this.#shared.has(name));
    if (missing.length > 0) {
      const isCounted = this.#isGoingOn ? (limit: Limit) => !holdsPlace(limit) : undefined;
      const part = new Part(this.#sent, route, route.share(missing), this.#app, isCounted);
      if (this.#sent.answer !== undefined) part.keepAt(this.#sent.request);
      for (const name of missing) this.#shared.set(name, part);
    }
    return [...new Set(route.shared.map((name) => this.#shared.get(name) as Part))];
  }

  /** It isn't over until this field has entered, or a limit refuses it, or its guards must have done so. */
  expect(field: FieldCall, arrival: MayRun): void {
    this.#expected.set(field, undefined);
    const waitForGuards = () => {
      const timer = setTimeout(() => this.forgo(field), GUARDS_MAY_TAKE_MS);
      this.#expected.set(field, timer.unref());
    };
    if (arrival === true) waitForGuards();
    else arrival.then(waitForGuards, () => this.forgo(field));
  }

  /** This field is no longer waited for. */
  forgo(field: FieldCall): void {
    clearTimeout(this.#expected.get(field));
    if (this.#expected.delete(field)) this.#look();
  }

  /** From here on, until `leave`, it isn't over. */
  enter(field: FieldCall): void {
    this.#running += 1;
    this.forgo(field);
  }

  /** A field runs now that has passed these. */
  run(shared: readonly Part[]): void {
    for (const part of shared) {
      if (!this.#begun.has(part)) part.run(this.#ended.promise);
      else if (part.exchange.callerLeft) throw makeCallerLeftException();
      this.#begun.add(part);
    }
  }

  leave(): void {
    this.#running -= 1;
    this.#look();
  }

  #look(): void {
    if (!this.#canEnd) return;
    if (this.#sent.answer?.exchange.isOver) this.#end();
    // Nobody tells when an answer over a WebSocket is out. The next field of a mutation begins before this, unless
    // something between the two takes its time.
    if (this.#sent.answer === undefined)
      setImmediate(() => {
        if (this.#canEnd) this.#end();
      });
  }

  get #canEnd(): boolean {
    return this.#running === 0 && this.#expected.size === 0 && !this.#isOver;
  }

  #end(): void {
    this.#isOver = true;
    const fields = [...this.#fields];
    for (const field of fields) field.finish(this);
    const isLost = fields.some((field) => field.isLost);
    if (!isLost) this.#ended.resolve();
    // A field that a limit has refused has tried nothing.
    const statuses = fields.map((field) => (field.wasRefused ? HttpStatus.OK : field.status));
    for (const part of new Set(this.#shared.values())) {
      if (isLost) part.exchange.loseHandler();
      part.finishAs(statuses);
    }
  }
}

type Limit = Parameters<typeof holdsPlace>[0];

/** The operations that are on their way in an app. */
export class Operations {
  readonly #app: OpenApp;
  readonly #all = new WeakMap<object, Operation>();
  readonly #ofAttempts = new WeakMap<object, Operation>();

  constructor(app: OpenApp) {
    this.#app = app;
  }

  get app(): OpenApp {
    return this.#app;
  }

  /** Over a WebSocket, attempts have one of their own: it waits for the guards, and no place may be kept so long. */
  find(sent: SentQuery, isOfAttempts: boolean): Operation {
    const all = isOfAttempts ? this.#ofAttempts : this.#all;
    const known = all.get(sent.operation);
    if (known?.isOver === false) return known;
    const operation = new Operation(sent, this.#app, known !== undefined);
    all.set(sent.operation, operation);
    return operation;
  }
}
