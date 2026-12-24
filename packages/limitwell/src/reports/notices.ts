import { monotonicMs } from "../platform/clock.js";
import { writeWarning } from "../platform/console.js";
import { afterInBackground, type Cancel } from "../platform/timers.js";
import { describeThrown, onOneLine } from "./describe.js";
import { type Notice, NoticeCode } from "./notice.js";
import type { Observer } from "./observer.js";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** How long a change has to last until the log hears of it again within the hour. */
const LASTED_MS = 1000;

/** What happened, before it is known where it is written and how often it came. */
export interface NoticeContent {
  readonly code: NoticeCode;
  readonly message: string;
  /** Tells two things of one code apart that both have to be said within an hour. */
  readonly topic?: string;
  /** What it tells the state of, when that can change back and forth. The last line about it in the log has to be true. */
  readonly state?: string;
  /** It may be over with the next answer, so the log hears of it once an hour at most. */
  readonly isBrief?: boolean;
}

/** Where it happened, and the error behind it. */
export interface NoticePlace {
  readonly limit?: string | undefined;
  /** A function is called only when there is something to tell. */
  readonly route?: string | (() => string) | undefined;
  readonly error?: unknown;
}

export type Log = (notice: Notice) => void;

/** What the log says about something that changes back and forth. */
interface StateInLog {
  /** The kind of the last line. */
  said: string | undefined;
  /** The line that is due when the change has lasted. */
  next: { readonly kind: string; readonly cancel: Cancel; write: () => void } | undefined;
}

/**
 * Tells people what they should know: each thing at once, and then at most once an hour. What changes back and forth is
 * written again within the hour when a change has lasted, each side at most once a minute.
 */
export class Notices {
  readonly #limiter: string;
  /** Whether a message names the set of limits, since the app may have others. */
  readonly #isNamed: boolean;
  readonly #ownLog: Log | undefined;
  readonly #observers: readonly Observer[];
  #frameworkLog: Log | undefined;
  /** When each kind was last written to the log, and how many came since. */
  readonly #written = new Map<string, { at: number; count: number }>();
  readonly #states = new Map<string, StateInLog>();

  constructor(
    { limiter, isNamed }: { readonly limiter: string; readonly isNamed: boolean },
    log: Log | undefined,
    observers: readonly Observer[],
  ) {
    this.#limiter = limiter;
    this.#isNamed = isNamed;
    this.#ownLog = log;
    this.#observers = observers;
  }

  get isObserved(): boolean {
    return this.#observers.length > 0;
  }

  /** Used when the app named no log of its own. The first one stays. */
  useFrameworkLog(log: Log): void {
    this.#frameworkLog ??= log;
  }

  tell(content: NoticeContent, place: NoticePlace = {}): void {
    this.#tell(content, place, this.#tellFailure);
  }

  #tell(
    content: NoticeContent,
    { limit, route: named, error }: NoticePlace,
    whenObserverFails: (error: unknown) => void,
  ): void {
    const route = typeof named === "function" ? named() : named;
    const { code, topic = "", state, isBrief = false } = content;
    const now = monotonicMs();
    const kind = [code, limit, route, topic].join("\n");
    const written = this.#written.get(kind) ?? { at: Number.NEGATIVE_INFINITY, count: 0 };
    written.count++;
    this.#written.set(kind, written);
    // Only the count goes on: a flood tells the same again and again, and to write it out is dear.
    if (!this.isObserved && state === undefined && now - written.at < HOUR_MS) return;
    const notice: Notice = {
      code,
      message: fullMessage(
        content,
        { limit, route, error },
        this.#isNamed ? this.#limiter : undefined,
      ),
      limiter: this.#limiter,
      ...(limit === undefined ? {} : { limit }),
      ...(route === undefined ? {} : { route }),
      ...(error === undefined ? {} : { error }),
      count: written.count,
    };
    for (const observer of this.#observers)
      attempt((one) => one.notice?.(notice), observer, whenObserverFails);
    const write = () => {
      written.at = monotonicMs();
      written.count = 0;
      this.#write(notice);
    };
    const writtenAgoMs = now - written.at;
    if (isBrief && writtenAgoMs < HOUR_MS) return;
    if (state !== undefined) this.#writeState(state, kind, writtenAgoMs, write);
    else if (writtenAgoMs >= HOUR_MS) write();
  }

  #writeState(state: string, kind: string, writtenAgoMs: number, write: () => void): void {
    const inLog = this.#states.get(state) ?? { said: undefined, next: undefined };
    this.#states.set(state, inLog);
    const writeNow = () => {
      inLog.said = kind;
      inLog.next = undefined;
      write();
    };
    if (inLog.next?.kind === kind) {
      // Its time stays, and this one has the newest count.
      inLog.next.write = writeNow;
      return;
    }
    // What was still to be written doesn't hold any more.
    inLog.next?.cancel();
    inLog.next = undefined;
    if (writtenAgoMs >= HOUR_MS) {
      writeNow();
      return;
    }
    if (inLog.said === kind) return;
    const waitMs = Math.max(LASTED_MS, MINUTE_MS - writtenAgoMs);
    const cancel = afterInBackground(waitMs, () => inLog.next?.write());
    inLog.next = { kind, cancel, write: writeNow };
  }

  /** Writes what would have been written a little later. */
  close(): void {
    for (const { next } of this.#states.values()) {
      next?.cancel();
      next?.write();
    }
  }

  /** Tells every observer. One that throws changes nothing, and is reported. */
  observe(tell: (observer: Observer) => unknown): void {
    for (const observer of this.#observers) attempt(tell, observer, this.#tellFailure);
  }

  tellEnded(limits: readonly string[], heldMs: number): void {
    const limiter = this.#limiter;
    this.observe((observer) => observer.ended?.({ limiter, limits, heldMs }));
  }

  readonly #tellFailure = (error: unknown): void => {
    const content = {
      code: NoticeCode.CALLBACK_FAILED,
      message: "a function of your app threw. No decision depends on it",
    };
    // The observer that is told about the failure may be the one that fails, so that is the end of it.
    this.#tell(content, { error }, () => undefined);
  };

  #write(notice: Notice): void {
    // There is nowhere left to say that the console itself failed.
    const writeToConsole = () => attempt(writeWarning, lineFor(notice), () => undefined);
    const log = this.#ownLog ?? this.#frameworkLog;
    if (log === undefined) writeToConsole();
    else attempt(log, notice, writeToConsole);
  }
}

/** Runs a function of the app on which nothing may depend, also when it answers with a promise that rejects. */
function attempt<Given>(
  work: (given: Given) => unknown,
  given: Given,
  whenItFails: (error: unknown) => void,
): void {
  try {
    const answer = work(given);
    if (answer instanceof Promise) answer.catch(whenItFails);
  } catch (error) {
    whenItFails(error);
  }
}

/** A log of the app gets the count beside the message, and the console has nothing but this line. */
function lineFor({ message, count }: Notice): string {
  return count > 1 ? `${message} (${count} times since the last line)` : message;
}

function fullMessage(
  content: NoticeContent,
  { limit, route, error }: NoticePlace,
  limiter: string | undefined,
): string {
  const at = limit === undefined ? "" : ` at "${limit}"`;
  const within = limiter === undefined ? "" : ` in "${limiter}"`;
  const on = route === undefined ? "" : ` on ${route}`;
  const because = error === undefined ? "" : `: ${describeThrown(error)}`;
  return onOneLine(`limitwell ${content.code}${at}${within}${on}: ${content.message}${because}`);
}
