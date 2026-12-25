/** What a correction has to know about the charge that it corrects. */
export interface Mark {
  /** When this charge has drained, with everything that was used before it. */
  readonly drainedAt: number;
  /** The most of it that hadn't drained when this was written. */
  readonly undrained: number;
  /** Until when it counts, at a limit that counts exactly, and else 0. */
  readonly countsUntil: number;
  /** The most that can be taken off again of what counts exactly. */
  readonly atMost: number;
}

export function writeMark({ drainedAt, undrained, countsUntil, atMost }: Mark): string {
  return `${drainedAt}:${undrained}:${countsUntil}:${atMost}`;
}

export function readMark(text: string): Mark {
  const [drainedAt = 0, undrained = 0, until = 0, atMost = 0] = text.split(":").map(Number);
  return { drainedAt, undrained, countsUntil: until, atMost };
}
