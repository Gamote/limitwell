interface NodeProcess {
  readonly env?: Readonly<Record<string, string | undefined>>;
  on?(event: "beforeExit" | "exit", listener: (exitCode: number) => void): unknown;
}
/** Absent where the program isn't run by Node or by something that looks like it. */
declare const process: NodeProcess | undefined;

function nodeProcess(): NodeProcess | undefined {
  return typeof process === "undefined" ? undefined : process;
}

export function isProduction(): boolean {
  return nodeProcess()?.env?.["NODE_ENV"] === "production";
}

/** Calls the listener when the program ends by itself, and not when it ends with an error. */
export function whenProgramEnds(listener: () => void): void {
  const program = nodeProcess();
  const tell = (exitCode: number) => {
    if (exitCode === 0) listener();
  };
  // The second one is for a program that calls `process.exit()`.
  program?.on?.("beforeExit", tell);
  program?.on?.("exit", tell);
}
