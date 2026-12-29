// only-what-is-its-own: every source file of a package for a framework imports that framework, but for the way into the
// package. One that doesn't would serve the next framework as well, and belongs in packages/http. Nothing there names one
// of these frameworks or uses its words, not even in a comment, since what it says has to hold for all of them. Whether a file needs its
// framework, or only names a type of it, is for a review.
import { globSync, readFileSync } from "node:fs";
import path from "node:path";

/** What only one of them calls so. The names of the frameworks come from the packages. */
const WORDS = [
  "plugin",
  "onrequest",
  "preparsing",
  "prevalidation",
  "prehandler",
  "onsend",
  "onresponse",
  "preclose",
  "reply.send",
  "reply.code",
  "res.send",
  "res.status",
];

/** A framework whose package has an ordinary word for its name, by what a sentence calls it. */
const CALLED: Readonly<Record<string, string>> = { next: "next.js" };

const packages = path.resolve(import.meta.dirname, "../packages");

interface Manifest {
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

/** What a package needs from its app beside the core. Nothing for one that shares no code with other frameworks. */
function readFrameworks(folder: string): readonly string[] {
  const manifest: Manifest = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));
  const { peerDependencies = {}, devDependencies = {} } = manifest;
  if (!("@limitwell/http" in devDependencies)) return [];
  return Object.keys(peerDependencies).filter((name) => name !== "limitwell");
}

const found = globSync("*/package.json", { cwd: packages }).flatMap((manifest) => {
  const name = path.dirname(manifest);
  const frameworks = readFrameworks(path.join(packages, name));
  if (frameworks.length === 0) return [];
  return globSync(`${name}/src/**/*.ts`, { cwd: packages })
    .filter((file) => !/\.test(-d)?\.ts$/.test(file) && file !== `${name}/src/index.ts`)
    .map((file) => {
      const text = readFileSync(path.join(packages, file), "utf8");
      const usesOne = frameworks.some((one) => new RegExp(`from "${one}["/]`).test(text));
      return { file, usesOne, frameworks };
    });
});

const ofOne = found
  .filter(({ usesOne }) => !usesOne)
  .map(
    ({ file, frameworks }) =>
      `only-what-is-its-own: packages/${file} doesn't use ${frameworks.join(" or ")}, so it belongs in packages/http`,
  );

const names = found.flatMap(({ frameworks }) => frameworks.map((one) => CALLED[one] ?? one));
const all = new Set([...names, ...WORDS]);
const shared = globSync("http/src/**/*.ts", { cwd: packages });
const ofAll = shared.flatMap((file) => {
  const text = readFileSync(path.join(packages, file), "utf8").toLowerCase();
  const named = [...all].filter((word) => text.includes(word));
  return named.map(
    (word) =>
      `only-what-is-its-own: packages/${file} says "${word}", and what stands there has to hold for every framework`,
  );
});

const wrong = [...ofOne, ...ofAll];

if (wrong.length > 0) {
  console.error(wrong.join("\n"));
  process.exit(1);
}
console.log(
  `only-what-is-its-own: ${found.length} files use their framework, ${shared.length} shared ones name none`,
);
