import { type ClaimPart, resize } from "../claims/claim.js";
import { readSizeAgain } from "../claims/read-sizes.js";
import { findLongest, mayWait, waitsUntil } from "../claims/verdict.js";
import { atEndOfTurn, soon } from "../platform/timers.js";
import { Reason } from "../reports/answer.js";
import type { StoreLimitAnswer } from "../stores/store.js";
import type { Waiter } from "./line.js";

const LIMITS_IN_ONE_LOOK = 100;

/** By the question. Absent where nobody knows. */
type Answers = ReadonlyMap<string, StoreLimitAnswer | undefined>;

export interface ShorterWaitsParts {
  /** What these limits say, which takes nothing. Absent where nobody knows. Never rejects. */
  readonly look: (
    parts: readonly ClaimPart[],
  ) => Promise<readonly (StoreLimitAnswer | undefined)[]>;
  /** None of them is full, so this one waits on. */
  readonly waitOn: (waiter: Waiter) => void;
}

/**
 * For those who wait at one limit and may wait less long at another. When such a shorter time ends, this looks whether
 * that limit is full, since nobody waits for a limit longer than it allows.
 */
export class ShorterWaits {
  readonly #with: ShorterWaitsParts;
  /** Those whose time has ended since the last question. */
  #due: Waiter[] = [];
  #isLooking = false;

  constructor(parts: ShorterWaitsParts) {
    this.#with = parts;
  }

  /** When the next of these times ends, or has ended while it asked. Absent when none does before `until`. */
  nextEnd({ claim, looksUntil }: Waiter, until: number): number | undefined {
    let next: number | undefined;
    for (const part of claim.parts) {
      const end = waitsUntil(part, claim);
      if (mayWait(part) && end > looksUntil && end < (next ?? until)) next = end;
    }
    return next;
  }

  /**
   * Its time has ended at one of its limits. Only one question is on its way at a time, and whoever comes meanwhile goes
   * with the next one, so that many who wait don't flood the store.
   */
  end(waiter: Waiter, at: number): void {
    waiter.looksUntil = at;
    this.#due.push(waiter);
    if (this.#isLooking) return;
    this.#isLooking = true;
    (atEndOfTurn ?? soon)(() => void this.#lookForAll());
  }

  async #lookForAll(): Promise<void> {
    while (this.#due.length > 0) {
      const due = this.#due.filter(({ claim }) => !claim.isOver);
      this.#due = [];
      const answers = await this.#look(due);
      for (const waiter of due) this.#tell(waiter, answers);
    }
    this.#isLooking = false;
  }

  /** Asks about each limit once, however many wait for it. */
  async #look(due: readonly Waiter[]): Promise<Answers> {
    const asked = new Map<string, ClaimPart>();
    for (const part of due.flatMap(endedParts)) {
      resize(part, readSizeAgain(part) ?? part.limit.size);
      asked.set(questionFor(part), part);
    }
    const answers = new Map<string, StoreLimitAnswer | undefined>();
    const questions = [...asked];
    for (let from = 0; from < questions.length; from += LIMITS_IN_ONE_LOOK) {
      const some = questions.slice(from, from + LIMITS_IN_ONE_LOOK);
      const said = await this.#with.look(some.map(([, part]) => part));
      for (const [at, [question]] of some.entries()) answers.set(question, said[at]);
    }
    return answers;
  }

  #tell(waiter: Waiter, answers: Answers): void {
    // It asks for itself at this moment, and that answer decides.
    if (waiter.asksFor !== undefined) return;
    const full = endedParts(waiter).flatMap((part) => {
      const answer = answers.get(questionFor(part));
      return answer?.room === false ? [{ part, answer }] : [];
    });
    const longest = findLongest(full);
    if (longest === undefined) this.#with.waitOn(waiter);
    else {
      const { part, answer } = longest;
      waiter.refuse({ reason: Reason.OVER_LIMIT, part, waitMs: answer.waitMs });
    }
  }
}

/** The limits where it may not wait any more. */
function endedParts({ claim, looksUntil }: Waiter): readonly ClaimPart[] {
  return claim.parts.filter((part) => mayWait(part) && waitsUntil(part, claim) <= looksUntil);
}

/** The same for all who would get the same answer. */
function questionFor({ limit: { key, size, units } }: ClaimPart): string {
  return `${key}\n${size}\n${units}`;
}
