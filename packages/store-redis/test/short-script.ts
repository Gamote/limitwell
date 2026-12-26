import type { Redis } from "ioredis";
import type { Store, StoreAnswer, StoreLimit, StoreLimitAnswer } from "limitwell/store";
import { openWork } from "../../limitwell/src/stores/suite/limits.ts";
import { StoreProcess } from "../../limitwell/src/stores/suite/store-process.ts";
import { TestClock } from "../../limitwell/src/stores/suite/time.ts";
import { redis } from "../src/index.ts";
import { readLimitAnswers } from "../src/script-answers.ts";
import { CHECK } from "../src/scripts/check.ts";
import { FINISH } from "../src/scripts/finish.ts";
import { placeOfCall } from "../src/scripts/first-answer.ts";
import { limitArguments, limitKeys } from "../src/scripts/limits.ts";
import { ShortOutcome } from "../src/scripts/short/check.ts";
import { SHORT_END } from "../src/scripts/short/end.ts";
import { TIME } from "../src/scripts/time.ts";
import { newApp, showConnection } from "./open-stores.ts";

/** Sends one command. */
export type Send = ((command: string[]) => Promise<unknown>) & { readonly stream?: unknown };

/** The values of its first limit have this name, and those of the large script are never numbered. */
export function isShortCheck(script: string): boolean {
  return script.includes("local size1");
}

export function isLargeCheck(script: string): boolean {
  return script.includes("local admitted, allHaveRoom");
}

/** How many checks each of the two scripts has decided. */
export interface Decided {
  short: number;
  large: number;
}

export function countDecisions(send: Send, decided: Decided): Send {
  const count: Send = async (command) => {
    const answer = await send(command);
    const [, script = ""] = command;
    if (isLargeCheck(script)) decided.large++;
    const outcome = isShortCheck(script) && Array.isArray(answer) ? Number(answer[0]) : undefined;
    if (outcome === ShortOutcome.ADMITTED || outcome === ShortOutcome.REFUSED) decided.short++;
    return answer;
  };
  return showConnection(count, send);
}

/**
 * Leaves every decision to the large scripts, on the same counts, as a version of the library does that has no others.
 * The short script answers nothing then, as when it finds what it has no rule for.
 */
export function withoutShortScripts(send: Send): Send {
  const sendOthers: Send = async (command) => {
    const [name = "", script = "", keyCount = "", ...rest] = command;
    if (!/^eval/i.test(name)) return send(command);
    const [text = ""] = rest;
    // The store asks for the name of a script once. Here its text does as well.
    if (keyCount === "0" && (isShortCheck(text) || text === SHORT_END)) return text;
    if (isShortCheck(script)) return null;
    return send(script === SHORT_END ? endWithLarge(rest, Number(keyCount)) : command);
  };
  return showConnection(sendOthers, send);
}

/** The same store, with checks or ends of its own. */
export function changeStore(
  store: Store,
  { check, finish }: { readonly check?: Store["check"]; readonly finish?: Store["finish"] },
): Store {
  return {
    name: "changed",
    check: check ?? ((...values) => store.check(...values)),
    finish: finish ?? ((...values) => store.finish(...values)),
    renew: (...values) => store.renew(...values),
    pause: (...values) => store.pause(...values),
    inspect: (...values) => store.inspect(...values),
    reset: (...values) => store.reset(...values),
  };
}

/**
 * A store as a version of the library has it that knows no short script, and no order of those who wait. Its checks share
 * no code with ours.
 */
export function openLargeOnly(send: Send, app: string): Store {
  return changeStore(redis(withoutShortScripts(send), { app }), {
    check: async ({ process, number, limits: asked, placeLastsMs }) => {
      const limits = asked.map((limit) => ({ ...limit, waitedMs: undefined }));
      const call = placeOfCall(process, number);
      const keys = [call.key, ...limits.flatMap(limitKeys)].map((key) => `{${app}}:1:${key}`);
      const own = [call.field, `${process}.${number}`, placeLastsMs];
      const values = [...own, ...limits.flatMap(limitArguments)];
      const command = ["eval", CHECK(limits), keys.length, ...keys, ...values].map(String);
      const [admitted, ...answers] = (await send(command)) as readonly unknown[];
      return { admitted: String(admitted) === "1", limits: readLimitAnswers(limits, answers) };
    },
  });
}

/** While `isOn`, the deadline of a check is over before its answer is there. */
export interface Lateness {
  isOn: boolean;
}

export function withLateAnswers(store: Store, late: Lateness): Store {
  return changeStore(store, {
    check: (check, call) => {
      if (!late.isOn) return store.check(check, call);
      const deadline = new AbortController();
      const answer = store.check(check, { signal: deadline.signal });
      deadline.abort();
      return answer;
    },
  });
}

/** Whether what a key holds no longer matters. Redis lets go of such a key by its own clock, which doesn't stand still. */
const LIES_BEHIND: Readonly<Record<string, (numbers: readonly number[], now: number) => boolean>> =
  {
    period: ([endsAt = 0], now) => endsAt <= now,
    block: ([, , forgetAt = 0], now) => forgetAt <= now,
  };

/**
 * What is stored of each limit, as numbers and without what is over at this time: the short script can leave that for later.
 * What is kept of a call stands in another order, and shows in what a check answers that arrives again.
 */
export async function readStored(
  client: Redis,
  app: string,
  now: number,
  limits: readonly StoreLimit[],
) {
  const keys = (await client.keys(`{${app}}:*`)).toSorted();
  const stored = await Promise.all(
    keys.map(async (key) => {
      const name = key.slice(`{${app}}`.length);
      const kind = key.slice(key.lastIndexOf(":") + 1);
      if (/:(checks|calls):/.test(name) || kind === "data") return undefined;
      const isOver = LIES_BEHIND[kind];
      if (isOver !== undefined) {
        const numbers = readNumbers((await client.get(key)) ?? "");
        return isOver(numbers.map(Number), now) ? undefined : [name, numbers];
      }
      if (kind === "places") {
        const rest = withoutOver(await client.zrange(key, 0, -1, "WITHSCORES"), now);
        return rest.length === 0 ? undefined : [name, rest];
      }
      const limit = limits.find((one) => name.endsWith(`:${one.key}`));
      const text = await client.getBuffer(key);
      const count = text === null ? undefined : readCount(text, now, limit?.groupMs ?? 0);
      return count === undefined ? undefined : [name, count];
    }),
  );
  return stored.filter((one) => one !== undefined);
}

/** The first byte of a count that is packed is at least this one, and says how long its numbers are. */
const PACKED = 64;

/** The numbers of a count, read without any line of the scripts. Nothing when all of it is over. */
export function readCount(text: Buffer, now: number, groupMs: number) {
  const form = text.readUInt8(0);
  if (form >= PACKED) {
    const charges = readPacked(text, groupMs).filter(([ends]) => ends > now);
    return charges.length === 0 ? undefined : { charges };
  }
  const [used = 0, at = 0, microsecondsPerUnit = 0, pausedUntil = 0, , , ...groups] = Array.from(
    { length: (text.length - 1) / 8 },
    (_, i) => text.readDoubleBE(1 + 8 * i),
  );
  const charges = groups.flatMap((ends, i) =>
    i % 2 === 0 && ends > now ? [[ends, groups[i + 1]]] : [],
  );
  const isOver = at + (used * microsecondsPerUnit) / 1000 <= now && pausedUntil <= now;
  if (isOver && charges.length === 0) return undefined;
  return { level: isOver ? undefined : { used, at, microsecondsPerUnit, pausedUntil }, charges };
}

/** When each group ends, and its units. */
function readPacked(
  text: Buffer,
  groupMs: number,
): readonly (readonly [ends: number, units: number])[] {
  const form = text.readUInt8(0) - PACKED;
  const [endBytes = 0, unitBytes = 0] = [Math.floor(form / 8), form % 8].map((width) =>
    width === 5 ? 8 : width,
  );
  const read = (at: number, bytes: number) =>
    bytes === 8 ? text.readDoubleBE(at) : text.readUIntBE(at, bytes);
  const last = text.readDoubleBE(1);
  const total = unitBytes === 0 ? undefined : read(9, unitBytes);
  const groups: (readonly [number, number])[] = [];
  for (let i = 9 + unitBytes; i < text.length; i += endBytes + unitBytes) {
    const rest = read(i, endBytes);
    // The last time before the newest end that leaves this rest.
    let end = last;
    while (end % 256 ** endBytes !== rest) end--;
    groups.push([end * groupMs, unitBytes === 0 ? 1 : read(i + endBytes, unitBytes)]);
  }
  const sum = groups.reduce((all, [, units]) => all + units, 0);
  if (total !== undefined && total !== sum)
    throw new Error(`${total} in all, and ${sum} in groups`);
  return groups;
}

function withoutOver(pairs: readonly string[], now: number) {
  const members = pairs.flatMap((member, i) =>
    i % 2 === 0 ? [{ member: readNumbers(member), score: Number(pairs[i + 1]) }] : [],
  );
  const isOver = ({ score }: { readonly score: number }) => score <= now;
  const overUnits = members
    .filter(isOver)
    .reduce((sum, { member }) => sum + Number(member.at(-1)), 0);
  const rest = members
    .filter((one) => !isOver(one))
    .map(({ member, score }) => ({ member, score: member[0] === "#" ? score - overUnits : score }));
  const isEmpty = rest.some(({ member, score }) => member[0] === "#" && score === 1e15);
  return isEmpty ? [] : rest;
}

/** Each process has a name of its own, twelve hex digits, so of the name of a check only its number is left. */
function readNumbers(text: string): readonly (string | number)[] {
  const parts = text.replace(/\b[\da-f]{12}\.(\d+)/g, "check-$1").split(/[ :]/);
  return parts.map((part) => Number(part) || part);
}

function endWithLarge(rest: readonly string[], keyCount: number): string[] {
  const [place = "", ...units] = rest.slice(keyCount);
  const limits = units.map((one) => openWork(1, { units: Number(one) }));
  const parts = limits.flatMap((limit) => [...limitArguments(limit), 0, ""]);
  const keys = ["where-the-call-is-kept", ...rest.slice(0, keyCount)];
  return ["eval", FINISH(limits), keys.length, ...keys, 0, place, ...parts].map(String);
}

/** A clock that only the test moves, in milliseconds since 1970. */
export interface StandingClock {
  now: number;
}

const CLOCK_KEY = "clock";

/** The clock of every script stands still, so two stores that are asked the same have to answer the same. */
export function sendWithStandingClock(client: Redis, clock: StandingClock): Send {
  const send = async ([name = "", script = "", ...rest]: string[]) => {
    if (script.includes("sha1hex")) throw new Error("No script has a name here, only its text");
    if (name !== "eval") return client.call(name, script, ...rest);
    void client.set(CLOCK_KEY, clock.now.toFixed(3));
    const read = `\nlocal now = tonumber(redis.call('GET', '${CLOCK_KEY}'))\n`;
    return client.call(name, script.replace(TIME, read), ...rest);
  };
  return showConnection(send, client);
}

/** One process that uses all scripts, and one that has only the large ones. Each counts for itself. */
export function openBoth(client: Redis, clock: StandingClock) {
  const [app, largeApp] = [newApp(), newApp()];
  const send = sendWithStandingClock(client, clock);
  const openProcess = (store: Store) => new StoreProcess(store, "test", new TestClock());
  const late: Lateness = { isOn: false };
  const large = openProcess(withLateAnswers(openLargeOnly(send, largeApp), late));
  /** Our store, with both scripts, unless a test wants another one on the same counts. */
  const openOurs = (store = redis(send, { app })) => openProcess(withLateAnswers(store, late));
  return { app, largeApp, send, late, large, openOurs, openProcess };
}

/** All of an answer but the marks, which only the store itself has to understand. */
export function withoutMarks({ limits }: Pick<StoreAnswer, "limits">) {
  return limits.map(({ mark: _, ...answer }: StoreLimitAnswer) => answer);
}
