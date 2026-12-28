import { type Charge, type ChargedPart, holdsPlace } from "../claims/charge.js";
import { CountedBy } from "../claims/counted-by.js";
import { LimitKind } from "../limits/limit.js";
import { NoticeCode } from "../reports/notice.js";
import type { NoticeContent, Notices } from "../reports/notices.js";
import type { CallNumbers } from "../stores/call-numbers.js";
import type { StorePlace } from "../stores/store.js";
import { type StoreAccess, StoreLeftAlone } from "../stores/store-access.js";
import type { RunningWork, RunningWorks } from "./running-works.js";
import type { Unsent } from "./unsent.js";

/** How long a place lives in the store without being renewed: so long it stays taken when its process has died. */
export const PLACE_LASTS_MS = 30_000;
const PLACES_IN_ONE_CALL = 100;

export interface PlaceKeeperParts {
  readonly access: StoreAccess;
  /** Where this process counts while the store is away. */
  readonly local: StoreAccess;
  readonly numbers: CallNumbers;
  readonly runningWorks: RunningWorks;
  readonly unsent: Unsent;
  readonly notices: Notices;
}

interface OpenPlace {
  readonly work: RunningWork;
  readonly part: ChargedPart;
  readonly putBack: boolean;
}

/** Keeps the places of running work alive in the store, and lets this process know them when it has to count alone. */
export class PlaceKeeper {
  readonly #with: PlaceKeeperParts;

  constructor(parts: PlaceKeeperParts) {
    this.#with = parts;
  }

  /** From now on this process counts what it holds itself, also what only the store has counted so far. */
  async takeOver(): Promise<void> {
    const { local, numbers, runningWorks } = this.#with;
    const places = runningWorks
      .takeOver()
      .flatMap(({ charge }) =>
        charge.parts
          .filter(holdsPlace)
          .map(({ here }) => ({ check: charge.number, limit: here, putBack: true })),
      );
    // In one call, however many: whoever is counted next has to find all of them.
    const renew = { process: numbers.process, places, placeLastsMs: PLACE_LASTS_MS };
    await local.renew(renew);
  }

  /** All places live on. */
  async renewAll(): Promise<void> {
    for (const some of inGroups(this.#findPlaces(() => true))) await this.#renew(some);
  }

  /**
   * After an outage: writes the places into the store at once, all of them before the next check is sent, and first
   * those that it doesn't know. The others are renewed too when it may have been away for long. Answers whether all are
   * there.
   */
  async bringBack({ alsoKnown }: { readonly alsoKnown: boolean }): Promise<boolean> {
    const isUnknown = ({ charge }: RunningWork) =>
      charge.by === CountedBy.PROCESS && !charge.isInStoreToo;
    const unknown = this.#findPlaces(isUnknown);
    const known = alsoKnown ? this.#findPlaces((work) => !isUnknown(work)) : [];
    const groups = inGroups([...unknown, ...known]);
    const done = await Promise.all(groups.map((some) => this.#renew(some)));
    return done.every(Boolean);
  }

  #findPlaces(isWanted: (work: RunningWork) => boolean): readonly OpenPlace[] {
    return this.#with.runningWorks
      .all()
      .filter(isWanted)
      .flatMap((work) =>
        work.charge.parts.filter(holdsPlace).map((part) => ({
          work,
          part,
          putBack: mayComeBack(work.charge, part),
        })),
      );
  }

  /** Answers whether the store has done it. */
  async #renew(some: readonly OpenPlace[]): Promise<boolean> {
    const { access, numbers, unsent } = this.#with;
    // While the groups before it were renewed, work may have ended or let go of its place.
    const places = some.filter(
      ({ work, part }) => !work.isOver && work.charge.parts.includes(part),
    );
    if (places.length === 0) return true;
    const wereKnown = places.map(({ work }) => isInStore(work.charge));
    const renew = {
      process: numbers.process,
      placeLastsMs: PLACE_LASTS_MS,
      places: places.map(
        ({ work, part, putBack }): StorePlace => ({
          check: work.charge.number,
          limit: part.limit,
          putBack,
        }),
      ),
    };
    const checks = new Set(places.map(({ work }) => work.charge.number));
    const answer = access.renew(renew, () => {
      for (const check of checks) unsent.repeatEnds(check);
      void unsent.send();
    });
    const settled = answer.then(
      () => undefined,
      (error: unknown) => {
        if (error instanceof StoreLeftAlone) return;
        for (const check of checks) unsent.noteLate(check);
      },
    );
    for (const { work } of places) {
      const { charge } = work;
      // The one before may still be under way, over another connection.
      charge.renewal = charge.renewal?.then(() => settled) ?? settled;
      // They may be there from now on, also when this answer comes too late.
      if (charge.by === CountedBy.PROCESS) charge.mayBeInStore = true;
    }
    try {
      for (const at of await answer) {
        const place = places[at];
        if (place !== undefined && wereKnown[at]) this.#tellLost(place);
      }
    } catch {
      return false;
    }
    for (const { work } of places)
      if (work.charge.by === CountedBy.PROCESS) work.charge.isInStoreToo = true;
    return true;
  }

  #tellLost({ part, putBack }: OpenPlace): void {
    this.#with.notices.tell(putBack ? LOST_WORK : LOST_ATTEMPT, { limit: part.name });
  }
}

function isInStore({ by, isInStoreToo }: Charge): boolean {
  return by === CountedBy.STORE || isInStoreToo;
}

/** The place of an attempt that is gone has been counted as a failure, so it never comes back. */
function mayComeBack(charge: Charge, { limit }: ChargedPart): boolean {
  return limit.kind === LimitKind.CONCURRENCY || !isInStore(charge);
}

function inGroups<T>(all: readonly T[]): readonly (readonly T[])[] {
  const groups: T[][] = [];
  for (let from = 0; from < all.length; from += PLACES_IN_ONE_CALL)
    groups.push(all.slice(from, from + PLACES_IN_ONE_CALL));
  return groups;
}

const LOST_WORK: NoticeContent = {
  code: NoticeCode.STORE_FORGETS,
  topic: "place",
  message:
    "the store had lost the place of work that still runs. It was put back, and meanwhile others may have got in. Look whether the store was restarted, a replica took over, its clock was set ahead, or it drops keys when its memory is full",
};
const LOST_ATTEMPT: NoticeContent = {
  code: NoticeCode.STORE_FORGETS,
  topic: "attempt",
  message:
    "the store had lost the place of an attempt that still runs, so its result may be counted wrongly. Look whether the store was restarted, a replica took over, its clock was set ahead, or it drops keys when its memory is full",
};
