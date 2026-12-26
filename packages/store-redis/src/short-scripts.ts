import type {
  StoreAnswer,
  StoreCall,
  StoreCheck,
  StoreLimit,
  StoreLimitAnswer,
} from "limitwell/store";
import { createAbortController } from "./platform.js";
import type { ChecksKey, RememberedChecks } from "./remembered-checks.js";
import type { ScriptRunner } from "./script-runner.js";
import { limitKeys } from "./scripts/limits.js";
import { fillIn, findShortForm, type ShortForm, ShortOutcome } from "./scripts/short/check.js";
import { inOrderOfRequest, readRepeatedWork, readShortAnswer } from "./short-answers.js";

export interface ShortScriptsParts {
  readonly scripts: ScriptRunner;
  readonly remembered: RememberedChecks;
  readonly keyFor: (key: string) => string;
  /** For a check that a script has left undecided. `checks` is where it is remembered, if that has begun. */
  readonly checkAgain: (
    check: StoreCheck,
    call: StoreCall,
    checks: ChecksKey | undefined,
  ) => Promise<StoreAnswer>;
  readonly inspect: (
    limits: readonly StoreLimit[],
    call: StoreCall,
  ) => Promise<readonly StoreLimitAnswer[]>;
}

/**
 * Asks the short script, and the large one where only that can decide. Most requests need only the short one, and that
 * takes Redis half the time or less. So the rules of counting stand in both, and a test compares them.
 */
export class ShortScripts {
  readonly #with: ShortScriptsParts;
  /** For a check that has been charged. Its answer is wanted also when nobody waits: only that gives the charge back. */
  readonly #untilAnswered: StoreCall = { signal: createAbortController().signal };

  constructor(parts: ShortScriptsParts) {
    this.#with = parts;
  }

  /** Nothing when the short script doesn't know one of the limits. */
  check(check: StoreCheck, call: StoreCall): Promise<StoreAnswer> | undefined {
    const form = findShortForm(check.limits);
    if (form === undefined) return undefined;
    const { scripts, remembered, keyFor } = this.#with;
    const limits: string[] = [];
    for (const { limit } of form.limits)
      for (const key of limitKeys(limit)) limits.push(keyFor(key));
    const checks = form.keepsCall ? remembered.begin(check.process, check.number) : undefined;
    const answered = remembered.takeAnswered();
    const command = scripts.begin(form.script);
    fillIn(command, form, { limits, call: checks?.key, answered }, check);
    return scripts.run(form.script, command, call, (said) => {
      const numbers = readNumbers(said);
      const [outcome] = numbers;
      if (outcome !== ShortOutcome.ADMITTED && outcome !== ShortOutcome.REFUSED) {
        if (answered !== undefined) remembered.putBack(answered);
        return this.#decideOtherwise(form, outcome, check, call, checks);
      }
      if (checks !== undefined) remembered.end(checks);
      return readShortAnswer(form.limits, numbers);
    });
  }

  /** The short script has changed nothing. It knows this check from before, or only the large one can decide. */
  async #decideOtherwise(
    form: ShortForm,
    outcome: number | undefined,
    check: StoreCheck,
    call: StoreCall,
    checks: ChecksKey | undefined,
  ): Promise<StoreAnswer> {
    if (outcome === ShortOutcome.CAME_BEFORE)
      return this.#checkAfterShort(form, check, this.#untilAnswered, checks);
    if (outcome === ShortOutcome.HAS_PLACE) {
      // It keeps its place, whoever waits by now.
      const limits = check.limits.map((limit) => ({ ...limit, waitedMs: undefined }));
      return readRepeatedWork(await this.#with.inspect(limits, this.#untilAnswered));
    }
    return this.#checkAfterShort(form, check, call, checks);
  }

  /** In the order of the short script, since what either keeps of a check stands in that order. */
  async #checkAfterShort(
    form: ShortForm,
    check: StoreCheck,
    call: StoreCall,
    checks: ChecksKey | undefined,
  ): Promise<StoreAnswer> {
    const limits = form.limits.map(({ position }) => check.limits[position] as StoreLimit);
    const answer = await this.#with.checkAgain({ ...check, limits }, call, checks);
    return { ...answer, limits: inOrderOfRequest(form.limits, answer.limits) };
  }
}

/** Nothing where the script answered nothing. A client can hand on whole numbers as text. */
function readNumbers(said: unknown): readonly number[] {
  if (!Array.isArray(said) || (said[0] ?? null) === null) return [];
  return said.every(isNumber) ? said : said.map(Number);
}

function isNumber(one: unknown): one is number {
  return typeof one === "number";
}
