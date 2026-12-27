import { spawnSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../../..");
const EXPECTED = /^\s*\/\/ @ts-expect-error (.+)$/;

interface Mistake {
  readonly at: string;
  readonly sentence: string;
}

/** Compiles the type tests as if nobody had expected a mistake there. Answers what the compiler says, by place. */
function compileUnexpected(): { mistakes: Mistake[]; said: Map<string, string> } {
  const folder = mkdtempSync(path.join(tmpdir(), "limitwell-types-"));
  try {
    const mistakes: Mistake[] = [];
    const files = globSync("packages/*/src/**/*.test-d.ts", { cwd: root }).map((file) => {
      const name = file.replaceAll(path.sep, "-");
      const copy = path.join(copyPackage(folder, file), name);
      const lines = readFileSync(path.join(root, file), "utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        const sentence = EXPECTED.exec(line)?.[1];
        if (sentence !== undefined) mistakes.push({ at: `${name}:${index + 2}`, sentence });
      }
      const from = path.dirname(path.join(root, file));
      const code = lines
        .map((line) => line.replace("@ts-expect-error", ""))
        .join("\n")
        .replace(/from "(\..+?)"/g, (_, target) => `from "${path.join(from, target)}"`);
      writeFileSync(copy, code);
      return copy;
    });
    const typeRoots = [path.join(root, "node_modules", "@types")];
    writeFileSync(
      path.join(folder, "tsconfig.json"),
      JSON.stringify({
        extends: path.join(root, "tsconfig.json"),
        compilerOptions: { typeRoots, noUnusedLocals: false },
        include: [],
        files,
      }),
    );
    const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
    const { stdout } = spawnSync(process.execPath, [tsc, "-p", folder, "--pretty", "false"], {
      encoding: "utf8",
    });
    return { mistakes, said: readMessages(stdout) };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** A folder for the copies from one package, where they find the same dependencies as in the package itself. */
function copyPackage(folder: string, file: string): string {
  const [packages = "", name = ""] = file.split(path.sep);
  const copy = path.join(folder, name);
  if (!existsSync(copy)) {
    mkdirSync(copy);
    symlinkSync(path.join(root, packages, name, "node_modules"), path.join(copy, "node_modules"));
    writeFileSync(path.join(copy, "package.json"), JSON.stringify({ type: "module" }));
  }
  return copy;
}

/** A message is one line with its place, and the indented lines below it. */
function readMessages(output: string): Map<string, string> {
  const said = new Map<string, string>();
  let at = "";
  for (const line of output.split("\n")) {
    const [, file, number] = /^(?:.*\/)?([^/(]+)\((\d+),\d+\): error/.exec(line) ?? [];
    if (file !== undefined) at = `${file}:${number}`;
    if (line !== "") said.set(at, `${said.get(at) ?? ""}${line}\n`);
  }
  return said;
}

it("refuses every mistake in the settings and the questions of an app on its own line, in the words that help", () => {
  const { mistakes, said } = compileUnexpected();
  const wrong = mistakes
    .filter(({ at, sentence }) => !said.get(at)?.replaceAll('\\"', '"').includes(sentence))
    .map(({ at, sentence }) => ({ at, sentence, said: said.get(at) }));
  expect(wrong).toEqual([]);
  expect([...said.keys()].sort()).toEqual(mistakes.map(({ at }) => at).sort());
  expect(mistakes.length).toBeGreaterThan(0);
});
