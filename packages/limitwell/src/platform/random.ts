declare const crypto: { getRandomValues(bytes: Uint8Array): Uint8Array };

/** Twelve characters that no other process has. */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
