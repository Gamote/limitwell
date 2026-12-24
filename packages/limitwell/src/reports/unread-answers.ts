import { monotonicMs } from "../platform/clock.js";
import { whenProgramEnds } from "../platform/program.js";
import type { Allowed, Refused } from "./answer.js";
import { NoticeCode } from "./notice.js";
import type { Notices } from "./notices.js";

const PATIENCE_MS = 10_000;

/** What gave the answer. */
export const CallKind = { TAKE: "TAKE", RUN: "RUN", HOLD: "HOLD" } as const;
export type CallKind = (typeof CallKind)[keyof typeof CallKind];

interface Watched {
  readonly asked: CallKind;
  readonly since: number;
  wasRead: boolean;
}

interface AtLimit {
  readonly name: string;
  /** How many answers there were, by what gave them. */
  readonly answers: Record<CallKind, number>;
  watched: Watched | undefined;
}

/** So many answers of each limit are watched from the beginning, and from then on one of so many. */
const WATCHED_FIRST = 100;
/** Not 100: where two places of an app take turns at a limit, all of those would come from the same one. */
const WATCHED_LATER = 101;

/** Whoever watches answers, so that a program that ends at once is told as well. */
const watchers = new Set<UnreadAnswers>();
let isListening = false;

/** What Node prints for an object, without the getters below. */
const PRINTED = Symbol.for("nodejs.util.inspect.custom");

/**
 * Finds answers at which nobody looks. An answer is an object, so `if (await limits.take(...))` is always true, and then
 * nothing is limited. Watching one costs as much as deciding about it, and whoever forgets one forgets it each time. So
 * the first answers of each limit are watched and then only some, one at a time.
 */
export class UnreadAnswers {
  readonly #notices: Notices;
  /** By name. */
  readonly #limits: ReadonlyMap<string, AtLimit>;
  /** Stands in place of the caller at a limit that isn't asked. */
  readonly #skip: unknown;
  #isClosed = false;

  constructor(limits: readonly string[], skip: unknown, notices: Notices) {
    this.#limits = new Map(
      limits.map((name) => [
        name,
        { name, answers: { TAKE: 0, RUN: 0, HOLD: 0 }, watched: undefined },
      ]),
    );
    this.#skip = skip;
    this.#notices = notices;
  }

  watch<Answer extends Allowed<string> | Refused>(
    answer: Answer,
    who: Readonly<Record<string, unknown>>,
    asked: CallKind,
  ): Answer {
    if (this.#isClosed) return answer;
    let chosen: AtLimit[] | undefined;
    // Without a list of the names, which every answer would pay for.
    for (const name in who) {
      const limit = who[name] === this.#skip ? undefined : this.#limits.get(name);
      if (limit === undefined || !isChosen(limit, asked)) continue;
      chosen ??= [];
      chosen.push(limit);
    }
    return chosen === undefined ? answer : this.#watch(answer, chosen, asked);
  }

  #watch<Answer extends Allowed<string> | Refused>(
    answer: Answer,
    chosen: readonly AtLimit[],
    asked: CallKind,
  ): Answer {
    const since = monotonicMs();
    const unwatched = chosen.filter(({ watched }) => !isOpen(watched) || isLate(watched, since));
    if (unwatched.length === 0) return answer;
    this.tell();
    const watched: Watched = { asked, since, wasRead: false };
    for (const limit of unwatched) limit.watched = watched;
    listenToTheEnd(this);
    return noteReading(answer, watched);
  }

  /** Reports each answer that nobody has looked at in time. When the program ends, the time is over for all. */
  tell({ isTheEnd = false }: { readonly isTheEnd?: boolean } = {}): void {
    const now = monotonicMs();
    for (const limit of this.#limits.values()) {
      const { name, watched } = limit;
      if (!isOpen(watched) || !(isTheEnd || isLate(watched, now))) continue;
      limit.watched = undefined;
      const message = MESSAGES[watched.asked];
      this.#notices.tell({ code: NoticeCode.ANSWER_NOT_READ, message }, { limit: name });
    }
  }

  /** Watches no more answers. What nobody has looked at yet is told when the program ends. */
  close(): void {
    this.#isClosed = true;
    if (![...this.#limits.values()].some(({ watched }) => isOpen(watched))) watchers.delete(this);
  }
}

function isChosen({ answers }: AtLimit, asked: CallKind): boolean {
  const before = answers[asked]++;
  return before < WATCHED_FIRST || before % WATCHED_LATER === 0;
}

/** Has nobody looked at it yet? */
function isOpen(watched: Watched | undefined): watched is Watched {
  return watched !== undefined && !watched.wasRead;
}

function isLate({ since }: Watched, now: number): boolean {
  return now - since >= PATIENCE_MS;
}

const MESSAGES: Readonly<Record<CallKind, string>> = {
  TAKE: "nobody looked at `ok` in the answer of take(), so nothing is limited. Write `if (!answer.ok) return ...`, or `void answer.ok` if you only count",
  RUN: "the work was refused and didn't run, and nobody looked at `ok` in the answer, so nobody knows. Write `if (!answer.ok) return ...`, or `void answer.ok` if that is meant",
  HOLD: "the work was refused, and nobody looked at `ok` in the answer of hold(). Write `if (!held.ok) return ...` before the work, or `void held.ok` if that is meant",
};

/** The same answer, which notes when somebody reads what it says. Printing it isn't reading. */
function noteReading<Answer extends Allowed<string> | Refused>(
  answer: Answer,
  watched: Watched,
): Answer {
  const printed = { ...answer };
  for (const name of ["ok", "reason"] as const) {
    if (!(name in answer)) continue;
    const value: unknown = (answer as Partial<Refused>)[name];
    Object.defineProperty(answer, name, {
      enumerable: true,
      configurable: true,
      get: () => {
        watched.wasRead = true;
        return value;
      },
    });
  }
  return Object.defineProperty(answer, PRINTED, { value: () => printed });
}

function listenToTheEnd(watcher: UnreadAnswers): void {
  watchers.add(watcher);
  if (isListening) return;
  isListening = true;
  whenProgramEnds(() => {
    for (const one of watchers) one.tell({ isTheEnd: true });
    watchers.clear();
  });
}
