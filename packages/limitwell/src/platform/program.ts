interface NodeProcess {
  readonly env?: Readonly<Record<string, string | undefined>>;
  on?(event: "beforeExit" | "exit", listener: (exitCode: number) => void): unknown;
}
/** Absent where the program isn't run by Node or by something that looks like it. */
declare const process: NodeProcess | undefined;
/** Absent on some platforms. */
declare const navigator: { readonly userAgent?: string } | undefined;
interface DenoProgram {
  readonly permissions: {
    querySync(wanted: { name: "env"; variable: string }): { readonly state: string };
  };
}
/** Absent everywhere else. */
declare const Deno: DenoProgram | undefined;

function nodeProcess(): NodeProcess | undefined {
  return typeof process === "undefined" ? undefined : process;
}

export function isProduction(): boolean {
  return mayRead("NODE_ENV") && nodeProcess()?.env?.["NODE_ENV"] === "production";
}

/** Deno ends an attempt without a permission with an error, or stops the app and asks whoever sits at the terminal. */
function mayRead(variable: string): boolean {
  if (typeof Deno === "undefined") return true;
  return Deno.permissions.querySync({ name: "env", variable }).state === "granted";
}

/** Cloudflare's documentation names this as the way to tell. */
export function isOnCloudflareWorkers(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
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
