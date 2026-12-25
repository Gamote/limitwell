import { describe } from "../reports/describe.js";
import { NoticeCode } from "../reports/notice.js";
import type { NoticeContent, Notices } from "../reports/notices.js";

/** Lets go of all limits in an emergency, without a release. */
export const Override = {
  /** Every limit counts, and none refuses. */
  LOG_ONLY: "LOG_ONLY",
  /** Nothing is limited and nothing is counted. */
  OFF: "OFF",
} as const;
export type Override = (typeof Override)[keyof typeof Override];

/** The app's `override`, read on every request. */
export class OverrideSwitch {
  readonly #readFromApp: (() => unknown) | undefined;
  readonly #notices: Notices;
  readonly #whenChanged: () => void;
  #current: Override | undefined;

  constructor(readFromApp: (() => unknown) | undefined, notices: Notices, whenChanged: () => void) {
    this.#readFromApp = readFromApp;
    this.#notices = notices;
    this.#whenChanged = whenChanged;
  }

  /** What it said when it was last read. */
  get current(): Override | undefined {
    return this.#current;
  }

  read(): Override | undefined {
    if (this.#readFromApp === undefined) return undefined;
    const said = this.#ask(this.#readFromApp);
    if (said !== this.#current) {
      this.#current = said;
      this.#notices.tell(changed(said));
      this.#whenChanged();
    }
    return said;
  }

  #ask(readFromApp: () => unknown): Override | undefined {
    let said: unknown;
    try {
      said = readFromApp();
    } catch (error) {
      this.#notices.tell(
        {
          code: NoticeCode.CALLBACK_FAILED,
          topic: "override",
          message: "`override` threw, so nothing is switched",
        },
        { error },
      );
      return undefined;
    }
    if (said === undefined || said === Override.LOG_ONLY || said === Override.OFF) return said;
    this.#notices.tell({
      code: NoticeCode.OVERRIDDEN,
      topic: "neither",
      message: `\`override\` answered ${describe(said)}, so nothing is switched. Answer Override.LOG_ONLY, Override.OFF, or undefined`,
    });
    return undefined;
  }
}

function changed(to: Override | undefined): NoticeContent {
  const says = {
    LOG_ONLY:
      "every limit still counts, and none refuses, until `override` answers undefined again",
    OFF: "nothing is limited until `override` answers undefined again",
    NOTHING: "all limits work as written again",
  };
  const topic = to ?? "NOTHING";
  return { code: NoticeCode.OVERRIDDEN, topic, state: "override", message: says[topic] };
}
