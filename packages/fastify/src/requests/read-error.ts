import type { FastifyError } from "fastify";

/** Whose error it is. An app can throw anything, also nothing. */
export function readError(error: unknown): { isOfFramework: boolean; isTimeout: boolean } {
  const { code, validationContext }: Partial<FastifyError> = Object(error);
  // Fastify writes the context on the error of every validator, also of one that the app brings. Broken JSON is a plain
  // `SyntaxError` in older versions.
  const isAboutInput = error instanceof SyntaxError || validationContext !== undefined;
  return {
    isOfFramework: isAboutInput || String(code).startsWith("FST_ERR_"),
    isTimeout: code === "FST_ERR_HANDLER_TIMEOUT",
  };
}
