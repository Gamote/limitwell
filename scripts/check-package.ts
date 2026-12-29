// The packages as an app installs them: each one packed (which builds it) and unpacked into a folder
// where, as with pnpm, it finds only the packages it declares. Then an app's code is compiled against
// them with declarations and run, the documentation's examples are compiled, its reference is compared
// with the packages, and every package is loaded by import and by require. Each has few files to load, with
// maps that contain its sources, and a bundler leaves out what an app doesn't use.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compareReference, type ReferencePackage } from "./check-reference.ts";
import { Declarations } from "./read-declarations.ts";
import { DocumentationError, readExamples } from "./read-examples.ts";

const root = path.resolve(import.meta.dirname, "..");
/** The private package whose tests are an app's: it declares every package and framework they use. */
const tests = path.join(root, "packages", "tests");
const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
const oldestTsc = path.join(root, "node_modules", "typescript-5.6", "bin", "tsc");
const rolldown = path.join(root, "node_modules", "rolldown", "bin", "cli.mjs");
const unnameable =
  "A type the app's declarations name is not exported by any package: export it from the src/index.ts of the package it belongs to.";

/** The types that the examples need and no package here brings. */
const notInstalled = `// The types of better-auth name these three, which come from a browser and from Bun.
type HeadersInit = ConstructorParameters<typeof Headers>[0];
type JsonWebKey = import("node:crypto").webcrypto.JsonWebKey;
declare module "bun:sqlite" {
  export class Database {}
}
declare module "@nestjs/graphql" {
  export function Resolver(): ClassDecorator;
  export function Mutation(type: () => unknown, options?: { nullable?: boolean }): MethodDecorator;
  export function Args(name: string): ParameterDecorator;
}
declare module "@apollo/server" {
  import type { DocumentNode, GraphQLSchema } from "graphql";
  interface Operation<Context> {
    schema: GraphQLSchema;
    document: DocumentNode;
    operationName: string | null;
    request: { variables?: Record<string, any> };
    contextValue: Context;
  }
  interface Plugin<Context> {
    requestDidStart(): Promise<{ didResolveOperation(it: Operation<Context>): Promise<void> }>;
  }
  export class ApolloServer<Context> {
    constructor(config: { typeDefs: string; plugins?: Plugin<Context>[] });
  }
}
declare module "graphql-yoga" {
  import type { DocumentNode, GraphQLSchema } from "graphql";
  interface Execution<Context> {
    schema: GraphQLSchema;
    document: DocumentNode;
    operationName?: string | null;
    variableValues?: any;
    contextValue: Context;
  }
  export interface Plugin<Context> {
    onExecute(it: { args: Execution<Context> }): Promise<void>;
  }
  export function createYoga<Context>(options: {
    schema: GraphQLSchema;
    context(initial: { request: Request }): Promise<Context>;
    plugins?: (Plugin<any> | {})[];
  }): unknown;
}
declare module "mercurius" {
  import type { FastifyPluginAsync, FastifyRequest } from "fastify";
  import type { DocumentNode, GraphQLSchema } from "graphql";
  export interface MercuriusContext {}
  export interface MercuriusPlugin {
    addHook(
      name: "preExecution",
      hook: (
        schema: GraphQLSchema,
        source: DocumentNode,
        context: MercuriusContext,
        variables: Record<string, any>,
      ) => Promise<void>,
    ): void;
  }
  module "fastify" {
    interface FastifyInstance {
      graphql: MercuriusPlugin;
    }
  }
  interface Options {
    schema: string;
    context(request: FastifyRequest): Promise<object>;
  }
  const mercurius: FastifyPluginAsync<Options> & {
    ErrorWithProps: new (message: string, extensions?: object, statusCode?: number) => Error;
  };
  export default mercurius;
}
declare module "pg" {
  export class DatabaseError extends Error {}
  export interface PoolClient {
    query(sql: string, values?: unknown[]): Promise<{ rows: any[] }>;
    on(event: "error", listener: (error: Error) => void): this;
    off(event: "error", listener: (error: Error) => void): this;
    release(destroy?: boolean): void;
  }
  export interface PoolConfig {
    connectionString?: string | undefined;
    connectionTimeoutMillis?: number;
    statement_timeout?: number;
    idle_in_transaction_session_timeout?: number;
  }
  export class Pool {
    constructor(config?: PoolConfig);
    connect(): Promise<PoolClient>;
    on(event: "error", listener: (error: Error) => void): this;
    end(): Promise<void>;
  }
}
`;

/** The pages whose examples stand in an app of Next.js, and the settings that `create-next-app` gives it. */
const ofNext = ["docs/**/nextjs.md/**/*", "packages/nextjs/**/*"];
const ofNewNextApp = {
  target: "ES2017",
  lib: ["dom", "dom.iterable", "esnext"],
  module: "esnext",
  moduleResolution: "bundler",
  types: ["node"],
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  paths: { "@/*": ["./docs/frameworks/nextjs.md/*"] },
};

/** A longer line can't be read, such as one that holds a whole script for Redis. */
const LONGEST_LINE = 1000;

/** What the files of a package are made of: its own source, and what the packages for frameworks share. */
const MAY_CONTAIN = ["../src/", "../../http/src/"];

/**
 * An app waits at its start until Node has read everything in a module that is imported, and for that it may load more of
 * its own. This one costs next to nothing.
 */
const MAY_IMPORT_FROM_NODE = ["node:stream"];

/** The packages with types that bring those of Node along. */
const BRING_NODE_TYPES = ["@types/express"];

/** The most that an app gets which only uses `addressKey`, in bytes, when its bundler has made it small. */
const SMALLEST_APP = 5000;

interface Manifest {
  readonly name: string;
  readonly exports: Readonly<Record<string, string | { readonly default: string }>>;
  readonly private?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

interface SourceMap {
  readonly sources: readonly string[];
  readonly sourcesContent?: readonly (string | null)[];
}

class PackageCheckError extends Error {}

/** `isExpected` looks at one error of the program, with its details. */
function run(
  command: string,
  args: readonly string[],
  cwd: string,
  isExpected: (error: string) => boolean = () => false,
): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PWD: cwd },
  });
  const output = `${result.stdout}${result.stderr}`.trim();
  const isWrong = (error: string) => !isExpected(error);
  if (result.status !== 0 && output.split(/\n(?=\S)/).some(isWrong))
    throw new PackageCheckError(`${command} ${args.join(" ")} failed:\n${output}`);
  return output;
}

/** The types of Next.js name packages that no app has, and change one of Node's. So its apps don't check the types of any package. */
const isWithinNext = (error: string) => /^[^(]*\/node_modules\/(next|@types\/node)\//.test(error);

/** Writes every example of the tracked Markdown files to a file of its own. A compiler error names the page. */
function writeExamples(folder: string): number {
  let count = 0;
  for (const page of run("git", ["ls-files", "*.md"], root).split("\n")) {
    if (lstatSync(path.join(root, page)).isSymbolicLink()) continue;
    for (const { name, type, code } of readExamples(
      page,
      readFileSync(path.join(root, page), "utf8"),
    )) {
      count += 1;
      const file = path.join(folder, page, name ?? `${count}.${type}`);
      if (existsSync(file))
        throw new PackageCheckError(
          `${page} has two examples named ${name}; give one of them another name`,
        );
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, code);
    }
  }
  return count;
}

function readManifest(folder: string): Manifest {
  return JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));
}

function link(target: string, modules: string, name: string): void {
  const place = path.join(modules, name);
  mkdirSync(path.dirname(place), { recursive: true });
  symlinkSync(target, place, "junction");
}

interface Installed {
  /** Where it is written. */
  readonly source: string;
  /** Where it was unpacked for the app. */
  readonly target: string;
}

/** Where a package of somebody else is, which one of ours asks its users to install. */
function findPeer(name: string, source: string, needed: string): string {
  const place = path.join(source, "node_modules", needed);
  if (!existsSync(place))
    throw new PackageCheckError(
      `${name} needs ${needed}, which is not installed here: add it to its devDependencies`,
    );
  return place;
}

/**
 * Packs the published packages and installs them for the app, each in a `node_modules` folder of its
 * own that holds, beside it, the packages it declares and no other.
 */
function install(work: string, app: string): ReadonlyMap<string, Installed> {
  const installed = new Map<string, Installed>();
  for (const folder of readdirSync(path.join(root, "packages"))) {
    // A package that was renamed leaves its build behind.
    if (!existsSync(path.join(root, "packages", folder, "package.json"))) continue;
    const source = path.join(root, "packages", folder);
    const { name, private: unpublished } = readManifest(source);
    if (unpublished) continue;
    const tarball = path.join(work, `${folder}.tgz`);
    run("pnpm", ["pack", "--out", tarball], source);
    const target = path.join(work, "packed", folder, "node_modules", name);
    mkdirSync(target, { recursive: true });
    run("tar", ["-xzf", tarball, "-C", target, "--strip-components=1"], work);
    installed.set(name, { source, target });
  }
  for (const [name, { source, target }] of installed) {
    const { dependencies = {}, peerDependencies = {} } = readManifest(target);
    const modules = target.slice(0, -name.length);
    for (const needed of Object.keys(dependencies)) {
      const found = installed.get(needed);
      if (found === undefined)
        throw new PackageCheckError(`${name} needs ${needed}, which is not a package of ours`);
      link(found.target, modules, needed);
    }
    for (const needed of Object.keys(peerDependencies))
      link(installed.get(needed)?.target ?? findPeer(name, source, needed), modules, needed);
  }
  for (const name of Object.keys(readManifest(tests).devDependencies ?? {}))
    link(
      installed.get(name)?.target ?? path.join(tests, "node_modules", name),
      path.join(app, "node_modules"),
      name,
    );
  return installed;
}

/**
 * Each package has one file of code for each way into it, and one for what they share, since an app that loads more starts
 * later. Beside each stand its declarations, and no others: nothing would lead an app to them.
 */
function checkFiles({ target }: Installed): void {
  const { name, exports } = readManifest(target);
  const waysIn = Object.values(exports).flatMap((way) =>
    typeof way === "string" ? [] : [path.basename(way.default)],
  );
  const expected = waysIn.length > 1 ? [...waysIn, "shared.js"] : waysIn;
  const found = readdirSync(path.join(target, "dist"), { encoding: "utf8", recursive: true });
  for (const ending of [".js", ".d.ts"]) {
    const files = found.filter((file) => file.endsWith(ending)).toSorted();
    const wanted = expected.map((file) => file.replace(/\.js$/, ending)).toSorted();
    if (files.join() !== wanted.join())
      throw new PackageCheckError(
        `${name} has the files ${files.join(", ")} in its dist, and not ${wanted.join(", ")}: see rolldown.config.ts`,
      );
  }
}

/** Whoever installs a package has what it declares and nothing else, also when it is only a type that is needed. */
function checkDeclarations({ target }: Installed): void {
  const { name, dependencies, peerDependencies } = readManifest(target);
  const declared = Object.keys({ ...dependencies, ...peerDependencies });
  const bringsNode = declared.some((one) => BRING_NODE_TYPES.includes(one));
  const dist = path.join(target, "dist");
  for (const file of readdirSync(dist).filter((one) => one.endsWith(".d.ts"))) {
    const code = readFileSync(path.join(dist, file), "utf8").replace(/\/\*.*?\*\//gs, "");
    const named = [...code.matchAll(/(?:from |import |import\()"([^".][^"]*)"/g)].map(
      ([, one]) => one,
    );
    const missing = named.find(
      (one = "") =>
        !(bringsNode && one.startsWith("node:")) &&
        !declared.some((known) => `${one}/`.startsWith(`${known}/`)),
    );
    if (missing !== undefined)
      throw new PackageCheckError(
        `dist/${file} in ${name} needs ${missing}, which its package.json doesn't declare: see \`external\` in rolldown.config.ts`,
      );
  }
}

/**
 * Whoever looks into a package finds code that can be read, and from the stack of an error a map leads to the TypeScript
 * that we wrote, which the map contains. A copy of the core in it would be a second one in the app.
 */
function checkCode({ target }: Installed): void {
  const { name } = readManifest(target);
  const dist = path.join(target, "dist");
  for (const file of readdirSync(dist).filter((one) => one.endsWith(".js"))) {
    const code = readFileSync(path.join(dist, file), "utf8");
    const long = code.split("\n").find((line) => line.length > LONGEST_LINE);
    if (long !== undefined)
      throw new PackageCheckError(
        `dist/${file} in ${name} has a line of ${long.length} characters, which nobody can read: ${long.trim().slice(0, 80)}… See rolldown.config.ts`,
      );
    const fromNode = [...code.matchAll(/^(?:import|export)\b[^;"]*"(node:[^"]+)"/gm)];
    const slow = fromNode.find(([, one = ""]) => !MAY_IMPORT_FROM_NODE.includes(one));
    if (slow !== undefined)
      throw new PackageCheckError(
        `dist/${file} in ${name} imports ${slow[1]}, which makes every app start later. Fetch it where it is needed: process.getBuiltinModule("${slow[1]}")`,
      );
    const map = path.join(dist, `${file}.map`);
    if (!existsSync(map) || !code.includes(`//# sourceMappingURL=${file}.map`))
      throw new PackageCheckError(
        `dist/${file} in ${name} doesn't lead to a source map: see rolldown.config.ts`,
      );
    const { sources, sourcesContent = [] }: SourceMap = JSON.parse(readFileSync(map, "utf8"));
    if (sources.length === 0 || sourcesContent.filter(Boolean).length !== sources.length)
      throw new PackageCheckError(
        `The source map of dist/${file} in ${name} doesn't contain its sources: see rolldown.config.ts`,
      );
    const foreign = sources.find((source) => !MAY_CONTAIN.some((own) => source.startsWith(own)));
    if (foreign !== undefined)
      throw new PackageCheckError(
        `imports-through-the-core-entry: dist/${file} in ${name} has a copy of ${foreign} and doesn't import it: see \`external\` in rolldown.config.ts`,
      );
  }
}

/**
 * With `"module": "commonjs"`, as in a NestJS project from before the summer of 2025, TypeScript looks for `types` in the
 * manifest and doesn't read `exports`.
 */
function compileWithOldSettings(app: string, packages: readonly string[]): void {
  const folder = path.join(app, "old-settings");
  mkdirSync(folder);
  const lines = packages.map((name, i) => `export * as from${i} from "${name}";`);
  writeFileSync(path.join(folder, "app.ts"), lines.join("\n"));
  const compilerOptions = {
    target: "ES2023",
    module: "commonjs",
    skipLibCheck: true,
    noEmit: true,
  };
  writeFileSync(
    path.join(folder, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { ...compilerOptions, types: [] }, files: ["app.ts"] }),
  );
  run(process.execPath, [oldestTsc, "-p", folder], app);
}

/** A bundler leaves out what an app doesn't use, but not what runs when a file is loaded. */
function checkWhatIsLeftOut(app: string): void {
  const file = path.join(app, "small.js");
  const bundle = path.join(app, "out", "small.js");
  writeFileSync(file, 'export { addressKey } from "limitwell";');
  run(process.execPath, [rolldown, file, "--minify", "--file", bundle], app);
  const { size } = statSync(bundle);
  if (size > SMALLEST_APP)
    throw new PackageCheckError(
      `an app that only uses addressKey gets ${size} bytes, and at most ${SMALLEST_APP} are expected. Something in Limitwell runs when it is loaded, so no bundler leaves it out. Bundle the same app without --minify to see it, and let it run when it is needed, or write /* @__PURE__ */ before a call whose result alone matters`,
    );
}

/**
 * Compares the API reference with the packages. Its programs are written into the app. They ask functions that no app
 * can reach, so the source is compiled once more, with a file for each of its own.
 */
function writeReferenceChecks(app: string, installed: ReadonlyMap<string, Installed>): number {
  const pages = run("git", ["ls-files", "docs/reference/*.md"], root).split("\n");
  const compile = (source: string, parts: string) =>
    run(process.execPath, [tsc, "-p", source, "--declaration", "false", "--outDir", parts], source);
  for (const { source, target } of installed.values()) compile(source, path.join(target, "parts"));
  const find = (name: string): ReferencePackage => {
    const folder = installed.get(name)?.target;
    if (folder === undefined) throw new PackageCheckError(`There is no package ${name}`);
    return { name, folder, declarations: new Declarations(path.join(folder, "dist")) };
  };
  const fastify = find("@limitwell/fastify");
  compile(path.join(root, "packages", "http"), path.join(fastify.folder, "parts", "http"));
  const { types, values, functions } = compareReference(
    Object.fromEntries(pages.map((page) => [page, readFileSync(path.join(root, page), "utf8")])),
    {
      core: find("limitwell"),
      express: find("@limitwell/express"),
      fastify,
      hono: find("@limitwell/hono"),
      nestjs: find("@limitwell/nestjs"),
      nextjs: find("@limitwell/nextjs"),
      prometheus: find("@limitwell/metrics-prometheus"),
      redis: find("@limitwell/store-redis"),
    },
  );
  writeFileSync(path.join(app, "examples", "reference.ts"), types);
  writeFileSync(path.join(app, "reference.js"), values);
  return functions;
}

function check(work: string): { packages: number; examples: number; functions: number } {
  const app = path.join(work, "app");
  const installed = install(work, app);
  const packages = [...installed.keys()];
  for (const one of installed.values()) {
    checkFiles(one);
    checkDeclarations(one);
    checkCode(one);
  }
  writeFileSync(path.join(app, "package.json"), JSON.stringify({ type: "module" }));
  mkdirSync(path.join(app, "src"));
  const parts = ["app", "on-hono", "on-next"];
  for (const part of parts)
    copyFileSync(
      path.join(tests, "test", "consumer", `${part}.ts`),
      path.join(app, "src", `${part}.ts`),
    );
  writeFileSync(
    path.join(app, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        // The newest that the oldest TypeScript knows.
        target: "ES2023",
        lib: ["ES2023"],
        module: "NodeNext",
        moduleResolution: "NodeNext",
        types: ["node"],
        strict: true,
        // NestJS is built on decorators in the form that TypeScript had before the standard.
        experimentalDecorators: true,
        declaration: true,
        outDir: "out",
        rootDir: "src",
      },
      files: parts.map((part) => `src/${part}.ts`),
    }),
  );
  writeFileSync(
    path.join(app, "tsconfig.oldest.json"),
    JSON.stringify({ extends: "./tsconfig.json", files: ["src/app.ts"] }),
  );
  mkdirSync(path.join(app, "examples"));
  const examples = writeExamples(path.join(app, "examples"));
  writeFileSync(path.join(app, "examples", "not-installed.d.ts"), notInstalled);
  const functions = writeReferenceChecks(app, installed);
  writeFileSync(
    path.join(app, "examples", "tsconfig.json"),
    JSON.stringify({
      extends: "../tsconfig.json",
      compilerOptions: {
        declaration: false,
        noEmit: true,
        rootDir: ".",
        lib: ["ES2024"],
        // Node runs a .ts file as it is, and then imports name the file with this ending.
        allowImportingTsExtensions: true,
        // A bundler finds these without the ending.
        paths: {
          "@/*": ["./docs/frameworks/nextjs.md/*.ts"],
          "next/*": ["../node_modules/next/*.d.ts"],
        },
      },
      files: [],
      include: ["."],
      exclude: ofNext,
    }),
  );
  writeFileSync(
    path.join(app, "examples", "tsconfig.next.json"),
    JSON.stringify({ compilerOptions: ofNewNextApp, include: ofNext }),
  );
  try {
    run(process.execPath, [oldestTsc, "-p", path.join(app, "tsconfig.oldest.json")], app);
    run(process.execPath, [tsc, "-p", app], app, isWithinNext);
  } catch (error) {
    if (error instanceof PackageCheckError && error.message.includes("cannot be named"))
      throw new PackageCheckError(`${error.message}\n${unnameable}`);
    throw error;
  }
  compileWithOldSettings(app, packages);
  // Without any file to compile, the compiler reports an error.
  if (examples > 0) {
    run(process.execPath, [tsc, "-p", path.join(app, "examples")], app, isWithinNext);
    run(process.execPath, [tsc, "-p", path.join(app, "examples", "tsconfig.next.json")], app);
  }
  run(process.execPath, [path.join(app, "reference.js")], app);
  for (const part of parts) {
    const declarations = readFileSync(path.join(app, "out", `${part}.d.ts`), "utf8");
    const deep = declarations.match(/import\("(?:\.|\/|[^"]*node_modules)[^"]*"\)\.\w+/g);
    if (deep !== null)
      throw new PackageCheckError(
        `${part}.d.ts reaches into a package's files, which an app elsewhere cannot resolve:\n${deep.join("\n")}\n${unnameable}`,
      );
    run(process.execPath, [path.join(app, "out", `${part}.js`)], app);
  }

  const waysIn = [...installed.values()].flatMap(({ target }) => {
    const { name, exports } = readManifest(target);
    return Object.keys(exports).flatMap((way) =>
      way.endsWith(".json") ? [] : name + way.slice(1),
    );
  });
  writeFileSync(
    path.join(app, "load.js"),
    `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
for (const name of ${JSON.stringify(waysIn)}) {
  const imported = Object.keys(await import(name)).sort().join();
  const required = Object.keys(require(name)).sort().join();
  if (imported === "" || imported !== required)
    throw new Error(name + " exports " + JSON.stringify(imported) + " by import and " + JSON.stringify(required) + " by require");
}`,
  );
  run(process.execPath, [path.join(app, "load.js")], app);
  checkWhatIsLeftOut(app);
  return { packages: packages.length, examples, functions };
}

const work = mkdtempSync(path.join(tmpdir(), "limitwell-package-"));
try {
  const { packages, examples, functions } = check(work);
  console.log(
    `package check: ${packages} packages load by import and by require; an app compiles against them with declarations and runs; ${examples} examples in the documentation compile; ${functions} functions in the reference say what the code does; each package has few files, and an app gets only what it uses`,
  );
} catch (error) {
  if (!(error instanceof PackageCheckError || error instanceof DocumentationError)) throw error;
  console.error(`package check: ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
