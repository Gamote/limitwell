import { type Charge, type ChargedPart, holdsPlace } from "../claims/charge.js";
import { type Checked, type Claim, type ClaimPart, isNew } from "../claims/claim.js";
import { CountedBy } from "../claims/counted-by.js";
import { limitWithWait, mayRefuseAtOnce } from "../claims/verdict.js";
import { StoreDown } from "../limits/choices.js";
import { monotonicMs } from "../platform/clock.js";
import type { CallNumbers } from "../stores/call-numbers.js";
import type { MemoryStore } from "../stores/memory/memory.js";
import type { StoreAnswer, StoreCheck, StoreLimit, StoreLimitAnswer } from "../stores/store.js";
import { type StoreAccess, StoreLeftAlone } from "../stores/store-access.js";
import { createJob, endUnknownPlace } from "../work/finish-job.js";
import type { GivingBack } from "../work/giving-back.js";
import type { LastSeen } from "../work/last-seen.js";
import { PLACE_LASTS_MS, type PlaceKeeper } from "../work/place-keeper.js";
import type { Unsent } from "../work/unsent.js";
import type { KnownRefusals } from "./known-refusals.js";

export interface ClaimCounterParts {
  readonly access: StoreAccess;
  /** The store itself, where it can answer at once. */
  readonly memory: MemoryStore | undefined;
  /** Where this process counts while the store is away. */
  readonly local: StoreAccess;
  readonly numbers: CallNumbers;
  readonly placeKeeper: PlaceKeeper;
  readonly givingBack: GivingBack;
  readonly unsent: Unsent;
  /** Absent for `memory()`. */
  readonly knownRefusals: KnownRefusals | undefined;
  /** Absent when no limit needs it. */
  readonly lastSeen: LastSeen | undefined;
}

/** The answer of a limit that lets everybody through while the store is away. */
const LET_THROUGH: StoreLimitAnswer = {
  room: true,
  charged: false,
  left: Number.POSITIVE_INFINITY,
  fullAgainMs: 0,
  mark: "",
};

/** Asks the store for a claim, and this process while the store is away. */
export class ClaimCounter {
  readonly #with: ClaimCounterParts;

  constructor(parts: ClaimCounterParts) {
    this.#with = parts;
  }

  /**
   * The answer of `memory()`, and nothing where the store takes its time. Without `marks` nothing of it can be corrected
   * later.
   */
  countAtOnce({ parts }: Claim, marks: boolean): Checked | undefined {
    const { memory, numbers } = this.#with;
    if (memory === undefined) return undefined;
    const number = numbers.next();
    return checkedInStore(
      number,
      memory.checkAtOnce({ from: numbers, number, asked: parts, marks }),
    );
  }

  /** Never rejects because of the store. */
  async count(claim: Claim): Promise<Checked> {
    const { access, numbers, knownRefusals, lastSeen, unsent } = this.#with;
    // Until a late answer comes, the claim may have asked for more.
    const { parts } = claim;
    const number = numbers.next();
    const wasAsked = !access.isAway;
    const began = monotonicMs();
    const limits = parts.map((part) =>
      claim.hasWaited ? limitWithWait(part, claim, began) : part.limit,
    );
    let here: Checked | undefined;
    const whenLate = (late: StoreAnswer | undefined) => {
      if (late === undefined) return void unsent.repeatEnds(number);
      this.#takeLate(claim, createCharge(parts, checkedInStore(number, late)), here);
    };
    try {
      const answer = await access.check(this.#createCheck(number, limits), whenLate);
      const checked = checkedInStore(number, answer);
      if (!checked.admitted) knownRefusals?.remember(parts, checked, began);
      lastSeen?.note(parts, checked, began);
      return checked;
    } catch (error) {
      here = await this.#countHere(number, claim, error);
      return here;
    } finally {
      this.#addStoreTime(claim, began, wasAsked);
    }
  }

  /** None for `memory()`, which answers at once, and none when the store was left alone. */
  #addStoreTime(claim: Claim, began: number, wasAsked: boolean): void {
    if (this.#with.memory === undefined && wasAsked) claim.storeMs += monotonicMs() - began;
  }

  #createCheck(number: number, limits: readonly StoreLimit[]): StoreCheck {
    const { process } = this.#with.numbers;
    return { process, number, limits, placeLastsMs: PLACE_LASTS_MS };
  }

  /**
   * What the limits would say to a claim, which takes nothing. Never rejects because of the store.
   *
   * A new one goes behind others in every line, so for itself it has to know only which limits refuse it at once. In a
   * store that others use too it looks at all of them, and so finds what others have given back.
   */
  async look(claim: Claim): Promise<Checked> {
    const { access, local, knownRefusals, lastSeen } = this.#with;
    const { parts } = claim;
    const isAsked = access.canFail || !isNew(claim) ? () => true : mayRefuseAtOnce;
    const seen = { number: 0, admitted: false, mayBeInStore: false };
    const wasAsked = !access.isAway;
    const began = monotonicMs();
    try {
      const answers = await access.inspect(parts.filter(isAsked).map(({ limit }) => limit));
      const limits = spread(parts, answers, isAsked);
      const checked = { ...seen, by: CountedBy.STORE, limits };
      knownRefusals?.remember(parts, checked, began);
      lastSeen?.note(parts, checked, began);
      return checked;
    } catch {
      const by = CountedBy.PROCESS;
      const refusedAt = parts.find(refusesWithoutStore);
      if (refusedAt !== undefined) return { ...seen, by, limits: [], refusedAt };
      const answers = await local.inspect(parts.filter(isCountedHere).map(({ here }) => here));
      return { ...seen, by, limits: spread(parts, answers, isCountedHere, LET_THROUGH) };
    } finally {
      this.#addStoreTime(claim, began, wasAsked);
    }
  }

  /**
   * Whether these limits have room at this moment, which takes nothing. Absent where nobody knows. Never rejects because
   * of the store. It says nothing of a wait: whoever asks stands in no line there, and a place that is kept for somebody
   * else is free all the same.
   */
  async lookAt(parts: readonly ClaimPart[]): Promise<Checked["limits"]> {
    const { access, local, placeKeeper } = this.#with;
    try {
      return await access.inspect(parts.map(({ limit }) => ({ ...limit, waitedMs: undefined })));
    } catch {
      await placeKeeper.takeOver();
      const answers = await local.inspect(parts.filter(isCountedHere).map(({ here }) => here));
      return spread(parts, answers, isCountedHere);
    }
  }

  /** The store has charged this after its deadline, when this process had answered already, with what it knew `here`. */
  #takeLate(claim: Claim, late: Charge, here: Checked | undefined): void {
    const { givingBack } = this.#with;
    const charge = here !== undefined && claim.lastCheck === here ? findCharge(claim) : undefined;
    if (charge === undefined) return void givingBack.giveBackLate(late.number, late.parts);
    // The places are those of the work that was let in here. The rest is corrected with what it costs.
    void givingBack.giveBackLate(late.number);
    const parts = late.parts.filter((part) => !holdsPlace(part));
    charge.late = { ...late, parts, isLate: true };
    charge.whenChargedLate?.();
  }

  /** The store gave no answer but this error: each limit does what its `whenStoreDown` says. */
  async #countHere(
    number: number,
    { parts, isOver, hasLeft }: Claim,
    error: unknown,
  ): Promise<Checked> {
    const { local, placeKeeper, unsent } = this.#with;
    const holding = parts.filter(holdsPlace);
    const mayBeInStore = !(error instanceof StoreLeftAlone) && holding.length > 0;
    if (mayBeInStore) unsent.noteLate(number);
    const refusedAt = parts.find(refusesWithoutStore);
    // Whoever has left takes nothing from those whose answers are lost at the same moment.
    if (refusedAt !== undefined || isOver || hasLeft?.()) {
      if (mayBeInStore) this.#endInStore(number, holding);
      const by = CountedBy.PROCESS;
      return { number, by, admitted: false, limits: [], mayBeInStore, refusedAt };
    }
    await placeKeeper.takeOver();
    const limits = parts.filter(isCountedHere).map(({ here }) => here);
    const check = this.#createCheck(number, limits);
    const answer = await local.call((call) => local.store.check(check, call));
    const all = spread(parts, answer.limits, isCountedHere, LET_THROUGH);
    // The place of what was let in here is the place of that work, under the same number. All others end.
    const left = holding.filter((part) => !(answer.admitted && all[parts.indexOf(part)]?.charged));
    if (mayBeInStore && left.length > 0) this.#endInStore(number, left);
    return { number, by: CountedBy.PROCESS, admitted: answer.admitted, limits: all, mayBeInStore };
  }

  /** The check may have taken effect, although nobody heard so. Its places end as soon as the store answers again. */
  #endInStore(number: number, places: readonly ClaimPart[]): void {
    const { numbers, unsent } = this.#with;
    unsent.add(createJob(numbers.next(), number, places.map(endUnknownPlace)));
  }
}

function refusesWithoutStore({ settings, limit }: ClaimPart): boolean {
  return settings.whenStoreDown === StoreDown.REFUSE && limit.enforced;
}

function isCountedHere({ settings }: ClaimPart): boolean {
  return settings.whenStoreDown === StoreDown.COUNT_IN_PROCESS;
}

/** One answer for each part, when only some of them were asked. */
function spread(
  parts: readonly ClaimPart[],
  answers: readonly StoreLimitAnswer[],
  isAsked: (part: ClaimPart) => boolean,
  other?: StoreLimitAnswer,
): Checked["limits"] {
  let next = 0;
  return parts.map((part) => (isAsked(part) ? answers[next++] : undefined) ?? other);
}

function checkedInStore(number: number, { admitted, limits }: StoreAnswer): Checked {
  return { number, by: CountedBy.STORE, admitted, limits, mayBeInStore: false };
}

/** What a claim was charged when it was let in: the same each time. Nothing when nobody has counted it. */
export function findCharge(claim: Claim): Charge | undefined {
  const { parts, lastCheck } = claim;
  if (lastCheck?.admitted) claim.charge ??= createCharge(parts, lastCheck);
  return claim.charge;
}

/** What a claim was charged: nothing when it was refused. */
export function createCharge(parts: readonly ClaimPart[], checked: Checked): Charge {
  const { number, by, limits, mayBeInStore } = checked;
  const chargedParts: ChargedPart[] = [];
  for (const [at, { name, settings, limit, here }] of parts.entries()) {
    const answer = limits[at];
    if (!answer?.charged) continue;
    const { unit } = settings;
    chargedParts.push({ name, unit, limit, here, mark: answer.mark, units: limit.units });
  }
  return {
    number,
    by,
    parts: chargedParts,
    mayBeInStore,
    isInStoreToo: false,
    isHereToo: false,
    renewal: undefined,
    isLate: false,
    late: undefined,
    whenChargedLate: undefined,
  };
}
