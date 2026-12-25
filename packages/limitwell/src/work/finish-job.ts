import { type ChargedPart, type Correction, holdsPlace } from "../claims/charge.js";
import { CountedBy } from "../claims/counted-by.js";
import { monotonicMs } from "../platform/clock.js";
import type { StoreFinish } from "../stores/store.js";

export interface JobPart extends Correction {
  /** What it counted before this job. */
  readonly unitsBefore: number;
}

/** The end of a piece of work, or a correction of its cost, on its way to a store. */
export interface FinishJob {
  readonly number: number;
  /** The number of the check that charged it. */
  readonly check: number;
  readonly parts: readonly JobPart[];
  /** Just before it is sent for the first time. */
  readonly createdAt: number;
}

export function createJob(
  number: number,
  check: number,
  corrections: readonly Correction[],
): FinishJob {
  const parts = corrections.map(({ part, cost }) => ({ part, cost, unitsBefore: part.units }));
  return { number, check, parts, createdAt: monotonicMs() };
}

export function onlyPlaces(job: FinishJob): FinishJob {
  return { ...job, parts: job.parts.filter(({ part }) => holdsPlace(part)) };
}

/** What the store is asked, or the one of this process. The marks are read now, since an earlier job may have brought newer ones. */
export function toStoreFinish(
  process: string,
  { number, check, parts }: FinishJob,
  by: CountedBy,
): StoreFinish {
  return {
    process,
    number,
    check,
    parts: parts.map(({ part, cost, unitsBefore }) => {
      const limit = by === CountedBy.STORE ? part.limit : part.here;
      // A place is known by the units that it was taken with.
      return {
        limit: holdsPlace(part) ? limit : { ...limit, units: unitsBefore },
        mark: part.mark,
        cost,
      };
    }),
  };
}

export function takeMarks({ parts }: FinishJob, marks: readonly string[]): void {
  for (const [position, { part }] of parts.entries()) part.mark = marks[position] ?? "";
}

/** Ends a place that may have been taken, although nobody heard so. */
export function endUnknownPlace({
  name,
  limit,
  here,
}: Pick<ChargedPart, "name" | "limit" | "here">): Correction {
  return { part: { name, limit, here, unit: undefined, mark: "", units: limit.units }, cost: 0 };
}
