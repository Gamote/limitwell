/** Who decided. */
export const CountedBy = {
  STORE: "STORE",
  /** This process alone, because the store is away. */
  PROCESS: "PROCESS",
} as const;
export type CountedBy = (typeof CountedBy)[keyof typeof CountedBy];
