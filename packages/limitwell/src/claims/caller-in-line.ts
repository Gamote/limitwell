import { NoticeCode } from "../reports/notice.js";
import type { NoticeContent } from "../reports/notices.js";
import type { Claim, ClaimPart, Named } from "./claim.js";

/**
 * Who a request belongs to in the line of this limit: whoever the call names at the limit of `callerFrom`, and without
 * that at its other limits. All questions of one request count as one call. Absent when it names nobody there.
 */
export function callerInLine(
  part: ClaimPart,
  { parts, namedBefore }: Pick<Claim, "parts" | "namedBefore">,
): string | undefined {
  const callers = callersFor(part, [...namedBefore, ...parts]);
  if (callers.size === 0) return undefined;
  // In the same order for every call, whichever limit it names first.
  return JSON.stringify([...callers].sort());
}

/** Do several callers stand in one line of this limit? */
export function sharesLine({
  settings,
  isEveryone,
}: Pick<ClaimPart, "settings" | "isEveryone">): boolean {
  return isEveryone || settings.wait?.callerFrom !== undefined;
}

export function takesTurns(part: ClaimPart): boolean {
  return sharesLine(part) && part.settings.wait?.takeTurns === true;
}

/** What a person should know about who this request belongs to, at a limit whose line counts by caller or takes turns. */
export function unclearCaller(
  part: ClaimPart,
  named: readonly Named[],
  isAsked: (limit: string) => boolean,
): NoticeContent | undefined {
  const callerFrom = part.settings.wait?.callerFrom;
  if (callerFrom !== undefined) {
    if (isAsked(callerFrom)) return undefined;
    return unclear(
      `\`callerFrom\` is "${callerFrom}", and a call doesn't name that limit. So it waits as nobody's. Name it in the call, or write \`skip\` there`,
    );
  }
  if (!part.isEveryone || callersFor(part, named).size < 2) return undefined;
  const limits = named.filter(({ isEveryone }) => !isEveryone).map(({ name }) => name);
  const [first, ...others] = new Set(limits);
  return unclear(
    `a call names different callers at ${[first, ...others].join(" and ")}, so both together count as one caller. Write whose requests are meant, such as { callerFrom: "${first}" }`,
  );
}

function callersFor({ settings }: ClaimPart, named: readonly Named[]): ReadonlySet<string> {
  const from = settings.wait?.callerFrom;
  const meant = named.filter(
    ({ name, isEveryone }) => !isEveryone && (from === undefined || name === from),
  );
  return new Set(meant.map(({ caller }) => caller));
}

function unclear(message: string): NoticeContent {
  return { code: NoticeCode.CALLER_UNCLEAR, message };
}
