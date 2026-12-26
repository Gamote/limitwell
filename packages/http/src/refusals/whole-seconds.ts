/** Rounded up. A few milliseconds more than a whole second don't make it the next one. */
export function wholeSeconds(ms: number): number {
  return Math.ceil(ms / 1000 - 0.01);
}
