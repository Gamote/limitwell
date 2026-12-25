import { monotonicMs } from "../../platform/clock.js";
import { REMEMBER_CALLS_MS, type StoreCheck } from "../store.js";

type NumberedCheck = Pick<StoreCheck, "process" | "number">;

/** Then all are forgotten. What they have in their counts goes by its time from then on, until each asks again. */
const PROCESSES_AT_MOST = 10_000;

/**
 * Knows which checks of the limiters here can still arrive at the database, so that each count remembers them no longer
 * than that. Once a check was answered no copy of it comes any more. One that failed may have arrived all the same.
 */
export class ChecksUnderWay {
  readonly #processes = new Set<string>();
  /** How many copies of each are on their way. */
  readonly #copies = new Map<string, number>();
  /** The oldest first. */
  readonly #failed = new Map<{ readonly name: string }, number>();

  begin(check: NumberedCheck): void {
    this.#forgetFailed();
    if (this.#processes.size >= PROCESSES_AT_MOST) this.#processes.clear();
    this.#processes.add(check.process);
    const name = checkName(check);
    this.#copies.set(name, (this.#copies.get(name) ?? 0) + 1);
  }

  end(check: NumberedCheck): void {
    this.#endCopy(checkName(check));
  }

  /** Nobody knows whether it has arrived, so it counts as on its way for as long as it could arrive again. */
  fail(check: NumberedCheck): void {
    this.#failed.set({ name: checkName(check) }, monotonicMs());
  }

  /** Always for a check of another process, which only that one knows. */
  mayArrive(check: NumberedCheck): boolean {
    return !this.#processes.has(check.process) || this.#copies.has(checkName(check));
  }

  #endCopy(name: string): void {
    const others = (this.#copies.get(name) ?? 1) - 1;
    if (others === 0) this.#copies.delete(name);
    else this.#copies.set(name, others);
  }

  #forgetFailed(): void {
    if (this.#failed.size === 0) return;
    const now = monotonicMs();
    for (const [failed, at] of this.#failed) {
      if (now - at < REMEMBER_CALLS_MS) return;
      this.#failed.delete(failed);
      this.#endCopy(failed.name);
    }
  }
}

function checkName({ process, number }: NumberedCheck): string {
  return `${process}.${number}`;
}
