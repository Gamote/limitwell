// imports-go-one-way: a folder of a package imports only from those above it in its list, also when it needs a type and
// nothing else. So each can be read and changed without knowing the ones below it. Tests count too, since a test that
// needs a folder below shows that its subject does. Only what is there for all tests is free for them.
//
// imports-through-the-core-entry: no package reaches into another one by a path. Only the test of a store may, and only
// for what is there for the tests of all stores.
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const FOLDERS = {
  limitwell: [
    "platform", // what differs between platforms: time, timers, random numbers, hashes
    "reports", // what the app hears: answers, notices, observers
    "limits", // what an app writes once: limits, their settings, callers
    "callers", // how a caller becomes a key
    "stores", // what a store has to do, and the only way to ask one
    "counting", // the rules of counting
    "stores/define-store", // a store out of a function that changes a few texts
    "stores/memory",
    "claims", // what a request asks of its limits, and what the answers mean
    "waiting", // the lines of those who wait
    "work", // what runs, and what it gives back
    "deciding", // lets a request in, refuses it or lets it wait
    "limiter", // what an app calls
    "stores/suite", // the tests that every store passes
    ".",
  ],
  "store-redis": [
    "scripts", // what runs inside of Redis
    "scripts/short", // what the short scripts are made of
    ".",
  ],
  "store-postgres": ["."],
  http: [
    "refusals", // what a refused request gets: status, sentence, headers
    "web", // a request, its answer and a timer, as every platform has them
    "node", // streams, uploads and connections of Node
    "callers", // who is counted
    "routes", // which limits a route has to pass
    "requests", // the way of a request
    ".",
  ],
  fastify: [
    "routes", // where the limits of a route stand in Fastify
    "callers", // who is counted
    "requests", // the hooks of Fastify, and what the shared part leaves to it
    ".",
  ],
  express: [
    "callers", // who is counted
    "requests", // the middleware, and what the shared part leaves to Express
    ".",
  ],
  hono: [
    "callers", // who is counted
    "requests", // the middleware, and what the shared part leaves to Hono
    ".",
  ],
  nextjs: [
    "callers", // who is counted
    "requests", // the way of a request, and what the shared part leaves to Next.js
    ".",
  ],
  nestjs: [
    "callers", // who is counted
    "routes", // which limits a method has to pass, and whether NestJS sends it requests
    "requests", // the way of a request, and what the shared part leaves to NestJS
    "graphql", // the fields of a query, each and together
    ".",
  ],
  "metrics-prometheus": ["."],
};

function rank(folders: readonly string[], file: string): number {
  const around = folders.filter((folder) => join(file).startsWith(`${folder}/`));
  return around.length === 0
    ? folders.length - 1
    : Math.max(...around.map((folder) => folders.indexOf(folder)));
}

function isForTests(file: string, target: string): boolean {
  return /\.test(-d)?\.ts$/.test(file) && /^(stores\/suite|\.\.\/test)\//.test(target);
}

const IMPORTS = /(?:from|import|import\() ?"(\.[^"]+)"/g;

let count = 0;
const wrong = Object.entries(FOLDERS).flatMap(([name, folders]) => {
  const root = resolve(import.meta.dirname, "../packages", name, "src");
  const files = globSync("**/*.ts", { cwd: root });
  count += files.length;
  return files.flatMap((file) =>
    [...readFileSync(join(root, file), "utf8").matchAll(IMPORTS)]
      .map(([, target = ""]) => join(dirname(file), target))
      .filter((target) => rank(folders, target) > rank(folders, file) && !isForTests(file, target))
      .map(
        (target) =>
          `imports-go-one-way: ${name}/src/${file} imports ${target}, whose folder stands below`,
      ),
  );
});

const packages = resolve(import.meta.dirname, "../packages");
for (const source of globSync("*/src", { cwd: packages })) {
  const name = dirname(source);
  if (!Object.hasOwn(FOLDERS, name))
    wrong.push(`imports-go-one-way: packages/${name} has no list of its folders in this script`);
}

const FOR_TESTS_OF_STORES = /^limitwell\/(src\/stores\/suite|test)\/(?!.*\.test\.ts$)/;
/** For the tests of the pages, which belong to no package. */
const READS_PAGES = "../scripts/read-examples.ts";
for (const file of globSync("*/{src,test}/**/*.ts", { cwd: packages })) {
  const [name = "", folder] = file.split("/");
  const isTest = folder === "test" || /\.test(-d)?\.ts$/.test(file);
  const isTestOfStore = isTest && name.startsWith("store-");
  const paths = readFileSync(join(packages, file), "utf8").matchAll(IMPORTS);
  for (const [, path = ""] of paths) {
    const target = join(dirname(file), path);
    if (target.startsWith(`${name}/`) || (isTestOfStore && FOR_TESTS_OF_STORES.test(target)))
      continue;
    if (name === "tests" && target === READS_PAGES) continue;
    wrong.push(
      `imports-through-the-core-entry: packages/${file} imports packages/${target} by its path`,
    );
  }
}

if (wrong.length > 0) {
  console.error(wrong.join("\n"));
  process.exit(1);
}
console.log(`imports-go-one-way: ${count} files`);
