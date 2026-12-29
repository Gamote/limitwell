import type { Held } from "limitwell";

/** What a request holds from several questions, as one. An app gets nothing that could end it. */
export function joinHeld(
  all: readonly Held[],
  setCost: Held["setCost"] = (real) => {
    for (const held of all) held.setCost(real);
  },
): Held | undefined {
  const [first, ...more] = all;
  if (first === undefined) return undefined;
  const signals = all.map(({ signal }) => signal as AbortSignal);
  return {
    ok: true,
    limits: Object.assign({}, ...all.map(({ limits }) => limits)),
    signal: more.length === 0 ? first.signal : AbortSignal.any(signals),
    setCost,
  };
}
