// no-secret-doors: what `memory()` takes from the core, every other store can have as well. That is what `limitwell` and
// `limitwell/store` give out, and the rules of counting. Others get those through `defineStore`, but for what the
// memory store does while it stands in for another store that is away, and for `decideRate`, with which the limiter
// itself counts one rate in `memory()`. What knows nothing of limits is free, since a store of somebody else brings its
// own.
import { globSync, readFileSync } from "node:fs";
import path from "node:path";

const source = path.resolve(import.meta.dirname, "../packages/limitwell/src");
const MEMORY = "stores/memory/";
const RULES = "counting/";
const KNOWS_NO_LIMITS = ["platform/", "stores/linked-list.ts"];

/** `import … from`, `export … from`, `import "…"` and `import("…")`, of other files here. */
const TAKES = /^(?:import|export) ([^;"]+) from "(\.[^"]+)"|\bimport\b ?\(?"(\.[^"]+)"/gm;

interface Taken {
  readonly from: string;
  /** As it is called there. */
  readonly name: string;
}

/** What a file takes from other files here. Without a list of names that is all of the other file. */
function readTaken(file: string): readonly Taken[] {
  const text = readFileSync(path.join(source, file), "utf8");
  return [...text.matchAll(TAKES)].flatMap(([, names = "*", target, whole = ""]) => {
    const from = path.join(path.dirname(file), target ?? whole).replace(/\.js$/, ".ts");
    const listed = names.replace(/^type (?=[{*])|[{}]/g, "").split(",");
    return listed
      .map((name) => name.trim().replace(/^type | as .*$/g, ""))
      .filter((name) => name !== "")
      .map((name) => ({ from, name }));
  });
}

const givenOut = new Set(
  ["index.ts", "store.ts"].flatMap(readTaken).map(({ from, name }) => `${from} ${name}`),
);
const files = globSync(`${MEMORY}**/*.ts`, { cwd: source }).filter(
  (file) => !file.endsWith(".test.ts"),
);

const wrong = files.flatMap((file) =>
  readTaken(file)
    .filter(
      ({ from }) => ![MEMORY, RULES, ...KNOWS_NO_LIMITS].some((free) => from.startsWith(free)),
    )
    .filter(({ from, name }) => !givenOut.has(`${from} ${name}`))
    .map(
      ({ from, name }) =>
        `no-secret-doors: ${file} takes ${name} from ${from}, which no other store can have`,
    ),
);

if (wrong.length > 0) {
  console.error(wrong.join("\n"));
  process.exit(1);
}
console.log(
  `no-secret-doors: ${files.length} files of memory() take only what every store can have`,
);
