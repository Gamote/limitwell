import { REMEMBER_CALLS_MS } from "limitwell/store";

/** How many calls of a process share one key. As a small hash, each of them takes a few bytes more than its numbers. */
export const CALLS_IN_A_KEY = 128;

/** Checks have keys of their own, since those can go as soon as they are answered. */
export function nameOfChecks(process: string, position: number): string {
  return `checks:${process}:${position}`;
}

/** Every other call that changes a count. Whether it is sent again only the limiter knows. */
export function nameOfCalls(process: string, position: number): string {
  return `calls:${process}:${position}`;
}

/** Where such a call with this number is remembered, and under which name there. */
export function placeOfCall(process: string, number: number): { key: string; field: number } {
  return {
    key: nameOfCalls(process, Math.floor(number / CALLS_IN_A_KEY)),
    field: fieldOfCall(number),
  };
}

export function fieldOfCall(number: number): number {
  return number % CALLS_IN_A_KEY;
}

/** What a call was answered the first time. A client sends it again when its connection broke before the answer. */
export const FIRST_ANSWER = `
local REMEMBER_CALLS_MS = ${REMEMBER_CALLS_MS}

local function firstAnswer(key, call)
  local kept = redis.call('HGET', key, call)
  return kept and cmsgpack.unpack(kept)
end

local function keepAnswer(key, call, numbers)
  redis.call('HSET', key, call, cmsgpack.pack(numbers))
  redis.call('PEXPIRE', key, lifetime(REMEMBER_CALLS_MS))
end
`;
