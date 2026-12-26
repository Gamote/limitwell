/** What a function of an app answered. Nobody waits for a promise, and one that rejects would end the process. */
export function readAtOnce(answer: unknown): unknown {
  if (!(answer instanceof Promise)) return answer;
  answer.catch(() => undefined);
  throw new Error("It gave a promise, and nobody waits for that: let it answer at once");
}
