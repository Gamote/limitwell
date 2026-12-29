/** 42 and "42" are one caller, with a plan and without one. Whatever names nobody is one caller too. */
export function isSameCaller(one: unknown, other: unknown): boolean {
  return readId(one) === readId(other);
}

export function readId(who: unknown): unknown {
  const id: unknown = typeof who === "object" && who !== null && "id" in who ? who.id : who;
  if (typeof id === "number" || typeof id === "bigint") return String(id);
  return typeof id === "string" || typeof id === "symbol" ? id : undefined;
}
