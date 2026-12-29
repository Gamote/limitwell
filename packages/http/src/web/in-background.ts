/** Work that is due once and doesn't keep the process alive. Only Node's timers do that, and only they have `unref`. */
export function inBackground(ms: number, work: () => void): NodeJS.Timeout {
  const timer = setTimeout(work, ms);
  (timer as Partial<NodeJS.Timeout>).unref?.();
  return timer;
}
