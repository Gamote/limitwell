/** A page that doesn't fit together, or says something else than the code. */
export class DocumentationError extends Error {}

export interface Example {
  /** The name of its file, if it begins with one. */
  readonly name: string | undefined;
  readonly type: string;
  /** With empty lines above, so that each line has the same number as in the page. */
  readonly code: string;
}

/**
 * The `ts` and `tsx` blocks of a page. One that starts with its file's name, as in `// limits.ts` or
 * `// lib/limits.ts`, gets that name, so that the other blocks of the page can import it.
 *
 * What an example needs and its reader doesn't have to see stands in a comment, which Markdown doesn't show:
 * `<!-- ts`, the code, and `-->`, each on lines of its own. With a file's name it is a file like the others.
 * Without one it is what stands above the block that follows it in the reader's own file.
 */
export function readExamples(page: string, text: string): Example[] {
  const examples: Example[] = [];
  let above = "";
  let next = 0;
  for (const block of text.matchAll(/^(```|<!-- )(tsx?)\n(.*?)^(?:```|-->)$/gms)) {
    const { 0: whole, 1: opening, 2: type = "", 3: lines = "", index } = block;
    const line = text.slice(0, index).split("\n").length;
    if (above !== "" && index !== next)
      throw new DocumentationError(
        `${page}:${line} doesn't stand right below the comment that belongs above it`,
      );
    const code = above + "\n".repeat(line - above.split("\n").length + 1) + lines;
    const name = /^\/\/ (\S+\.tsx?)\n/.exec(lines)?.[1];
    const isAbove = opening !== "```" && name === undefined;
    if (!isAbove) examples.push({ name, type, code });
    above = isAbove ? code : "";
    next = index + whole.length + 1;
  }
  if (above !== "") throw new DocumentationError(`${page} ends with a comment above no example`);
  return examples;
}
