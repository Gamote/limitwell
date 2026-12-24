declare const console: { warn(message: string): void };

export function writeWarning(message: string): void {
  console.warn(message);
}
