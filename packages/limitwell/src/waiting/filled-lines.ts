import { sharesLine } from "../claims/caller-in-line.js";
import type { ClaimPart } from "../claims/claim.js";
import { monotonicMs } from "../platform/clock.js";
import { NoticeCode } from "../reports/notice.js";
import type { Notices } from "../reports/notices.js";
import { type Line, NOBODY, type Waiter } from "./line.js";

/** A line may be full all the time, and going through it for everybody who is refused would cost too much. */
const LOOK_AGAIN_MS = 1000;

interface Filler {
  readonly caller: string;
  readonly many: number;
  readonly length: number;
}

interface Look {
  readonly againAt: number;
  /** Who has more than half of the line. Absent when nobody has, and once it was told. */
  filler: Filler | undefined;
}

/** Tells that one caller fills the line which several share, while others are refused. */
export class FilledLines {
  readonly #notices: Notices;
  readonly #looks = new WeakMap<Line, Look>();

  constructor(notices: Notices) {
    this.#notices = notices;
  }

  /** The line is full, so this one is refused. */
  noteRefused(waiter: Waiter, line: Line, part: ClaimPart): void {
    if (part.settings.wait?.perCaller !== undefined || !sharesLine(part)) return;
    const look = this.#lookAt(line);
    const { filler } = look;
    // The one who fills it is refused most of all, and that is nobody else's trouble.
    if (filler === undefined || filler.caller === line.callerAt(waiter)) return;
    look.filler = undefined;
    const { many, length } = filler;
    this.#notices.tell(
      {
        code: NoticeCode.CALLER_FILLS_LINE,
        message: `${many} of the ${length} requests that wait are of one caller, and somebody else was refused. Let fewer of each caller wait, such as { maxWaiting: { perCaller: 3 } }`,
      },
      { limit: part.name },
    );
  }

  #lookAt(line: Line): Look {
    const now = monotonicMs();
    const last = this.#looks.get(line);
    if (last !== undefined && now < last.againAt) return last;
    const look = { againAt: now + LOOK_AGAIN_MS, filler: findFiller(line) };
    this.#looks.set(line, look);
    return look;
  }
}

function findFiller(line: Line): Filler | undefined {
  const { length } = line.waiters;
  const counts = new Map<string, number>();
  for (const one of line.waiters) {
    const caller = line.callerAt(one);
    counts.set(caller, (counts.get(caller) ?? 0) + 1);
  }
  // Those who name nobody aren't one caller, and a number for each caller wouldn't hold for them.
  counts.delete(NOBODY);
  for (const [caller, many] of counts) if (many > length / 2) return { caller, many, length };
  return undefined;
}
