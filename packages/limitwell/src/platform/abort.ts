/** What is needed of an `AbortSignal`, for a platform whose types aren't loaded. */
export interface MinimalAbortSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

/** The `AbortSignal` of the platform the app is compiled for. */
export type PlatformAbortSignal = typeof globalThis extends {
  AbortSignal: { prototype: infer Signal };
}
  ? Signal
  : MinimalAbortSignal;

interface PlatformAbortController {
  readonly signal: PlatformAbortSignal;
  abort(reason?: unknown): void;
}
declare const AbortController: new () => PlatformAbortController;

export function createAbortController(): PlatformAbortController {
  return new AbortController();
}
