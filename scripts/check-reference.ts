// Compares the API reference with the packages, so that they can't drift apart: which functions there are and
// what their arguments are called, the names of all options and fields, their types, and the defaults, the
// words of each constant, the codes of the notices, and the metrics.
//
// A type or a default written as code is compared, and one in plain words is left to its reader.
import type { Argument, Declarations } from "./read-declarations.ts";
import { DocumentationError } from "./read-examples.ts";

/** What a section of the reference is compared with. All of it is code that sees the exports of the packages. */
interface Documented {
  /**
   * The type of the options. `settings` reads them with every default filled in, and `call` is a call that refuses an
   * option it doesn't know.
   */
  readonly options?: { readonly type: string; readonly settings?: string; readonly call?: string };
  /** The types of what comes back when `ok` is `true`, and when it is `false`. */
  readonly answer?: { readonly allowed: string; readonly refused: string };
  /** The type whose fields the table lists. */
  readonly fields?: string;
}

const minute = "{ minutes: 1 }";
const withFallback = "{ fallback?: number }";
/** A limit that counts a unit can't have a block, so the type of one option stands in the way of the other. */
const rateOptions = `Omit<RateOptions<number, string>, "block"> & Pick<RateOptions<number, never>, "block"> & ${withFallback}`;

const limitOptions = (type: string, name: string, values: string): Documented => ({
  options: {
    type,
    call: `${name}(${values}, options)`,
    settings: `readSettings(${name}(${values}, options))`,
  },
});

/** `name` is a function that makes a limiter, and `framework` is what its types begin with. */
const makesLimiter = (framework: string, name: string): Documented => ({
  options: {
    type: `${framework}LimiterOptions<{ a: FailureLimit }>`,
    call: `exported.${name}(limits, options)`,
    settings: `checkOptions(adapterOf(limits), options, "${name}", { failed: () => "" })`,
  },
});

const metricsOptions = `NonNullable<Parameters<typeof import("@limitwell/metrics-prometheus").prometheus>[1]>`;

const documented: Readonly<Record<string, Documented>> = {
  "defineLimits()": {
    options: {
      type: "LimitsOptions",
      call: `defineLimits({ a: rate(1, ${minute}) }, options)`,
      settings: "readLimitsOptions(options)",
    },
  },
  "rate()": limitOptions(rateOptions, "rate", `1, ${minute}`),
  "concurrency()": limitOptions(
    `LimitOptions<number, string> & ${withFallback}`,
    "concurrency",
    "1",
  ),
  "failures()": limitOptions(
    `FailureOptions<number> & ${withFallback}`,
    "failures",
    `1, ${minute}`,
  ),
  "quota()": limitOptions(
    `QuotaOptions<number, string> & ${withFallback}`,
    "quota",
    "1, Every.MONTH",
  ),
  block: { fields: "Block" },
  "addressKey()": {
    options: {
      type: "AddressKeyOptions",
      settings: 'addressKey("2001:db8:1:2:3:4:5:6", options)',
    },
  },
  "memory()": { options: { type: "MemoryOptions", call: "memory(options)" } },
  "postgres()": {
    options: {
      type: "PostgresOptions",
      call: "fromPostgres.postgres({ reserve() {}, stats: {} }, options)",
    },
  },
  "redis()": { options: { type: "RedisOptions", call: "fromRedis.redis(() => {}, options)" } },
  "limits.take()": { answer: { allowed: "Allowed<string>", refused: "Refused" } },
  "limits.run()": { fields: "Done<string, unknown>" },
  "What you hold": { fields: "HeldOpen<string, string, true>" },
  "What is left": { fields: "LimitState" },
  "A notice": { fields: "Notice" },
  "A decision": { fields: "Decision" },
  "What each limit did": { fields: "LimitDecision" },
  "fastifyLimiter()": makesLimiter("Fastify", "fastifyLimiter"),
  "limiter.route()": {
    options: {
      type: 'NonNullable<Parameters<FastifyLimiter<{ a: RateLimit<string, "tokens"> }>["route"]>[1]>',
    },
  },
  "expressLimiter()": makesLimiter("Express", "expressLimiter"),
  "honoLimiter()": makesLimiter("Hono", "honoLimiter"),
  "nextLimiter()": makesLimiter("Next", "nextLimiter"),
  // On Express, on Hono and on Next.js.
  "limiter()": {
    options: {
      type: "NonNullable<Parameters<ExpressLimiter<Tokens>>[1] & Parameters<HonoLimiter<Tokens>>[1] & Parameters<NextLimiter<Tokens>>[2]>",
    },
  },
  "nestLimiter()": makesLimiter("Nest", "nestLimiter"),
  "@Limit()": {
    options: { type: 'Exclude<Parameters<NestLimiter<Tokens>["Limit"]>[1], undefined>' },
  },
  "prometheus()": {
    options: { type: metricsOptions, call: "fromPrometheus.prometheus(new Registry(), options)" },
  },
  buckets: {
    options: {
      type: `NonNullable<${metricsOptions}["buckets"]>`,
      call: "readRanges({ buckets: options })",
      settings: "readRanges({ buckets: options })",
    },
  },
};

interface Row {
  /** Where it stands, for an error. */
  readonly at: string;
  readonly name: string;
  /** The other cells, by the heading of their column. */
  readonly cells: Readonly<Record<string, string>>;
}

interface Section {
  readonly title: string;
  readonly at: string;
  /** The rows of its tables, by the heading of their first column. */
  readonly rows: Record<string, Row[]>;
  /** What stands in its `js` block, such as `rate(size, period, options?)`. */
  call?: string;
}

const splitRow = (line: string) =>
  line
    .split(/(?<!\\)\|/)
    .slice(1, -1)
    .map((cell) =>
      cell
        .trim()
        .replaceAll("\\|", "|")
        .replace(/\[(`[^`]*`)\]\([^)]*\)/g, "$1"),
    );

/** Each heading of a page with the tables below it. */
function readSections(page: string, text: string): Section[] {
  const sections: Section[] = [];
  let headings: string[] = [];
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const at = `${page}:${index + 1}`;
    const title = /^#{2,} (.*?)(?: <a .*)?$/.exec(line)?.[1];
    if (title !== undefined) sections.push({ title: title.replaceAll("`", ""), at, rows: {} });
    const section = sections.at(-1);
    if (section === undefined) continue;
    if (line === "```js" && section.call === undefined) section.call = lines[index + 1] ?? "";
    if (!line.startsWith("|")) {
      headings = [];
      continue;
    }
    const cells = splitRow(line);
    if (headings.length === 0) headings = cells;
    else if (!/^[|\s:-]+$/.test(line)) {
      const kind = headings[0] ?? "";
      const rows = section.rows[kind] ?? [];
      section.rows[kind] = rows;
      rows.push({
        at,
        name: (cells[0] ?? "").replaceAll("`", ""),
        cells: Object.fromEntries(
          headings.map((heading, column) => [heading, cells[column] ?? ""]),
        ),
      });
    }
  }
  return sections;
}

/** The type in a cell, such as "`OverLimit` or `Wait`". Nothing when the cell says it in words. */
function readType({ at, cells }: Row): string | undefined {
  const cell = cells["Type"] ?? "";
  const spans = [...cell.matchAll(/`([^`]+)`/g)].map(([, code = ""]) => `(${typeArguments(code)})`);
  if (spans.length === 0) return undefined;
  if (!/^(?:,| or |\s)*$/.test(cell.replace(/`[^`]+`/g, "")))
    throw new DocumentationError(`${at}: write the type as code or in words, and not as both`);
  return spans.join(" | ");
}

/** A function is written without the types of its arguments, `(request) => boolean`, and they can be anything here. */
const typeArguments = (code: string) =>
  code.replace(
    /^\(([\w, ]+)\) =>/,
    (_, names: string) => `(${names.replace(/\w+/g, "$&: any")}) =>`,
  );

/** The default in a cell, if it is written as code. */
const readDefault = ({ cells }: Row) => /^`([^`]+)`$/.exec(cells["Default"] ?? "")?.[1];

const isRequired = ({ cells }: Row) => cells["Default"]?.startsWith("required") ?? false;

const inOrder = (names: readonly string[]) => [...names].sort().join(", ");

/** Compares the call at the head of an entry, and the table of its arguments, with the declaration. */
function compareArguments(section: Section, declared: readonly Argument[], from: Declarations) {
  const { title, at, call = "" } = section;
  const name = title.slice(0, -2);
  const called = declared.map(({ name: argument }) => argument);
  const list = declared.map(
    ({ name: argument, mayBeLeftOut }) => argument + (mayBeLeftOut ? "?" : ""),
  );
  const wanted = `${name}(${list.join(", ")})${name.startsWith("@") ? "" : ";"}`;
  if (call.replace(/^await /, "") !== wanted)
    throw new DocumentationError(`${at}: the call is \`${wanted}\`, and here it is \`${call}\``);

  const rows = section.rows["Argument"] ?? [];
  const written = [...new Set(rows.map((row) => row.name.replace(/\..*/, "")))];
  if (written.join() !== called.join())
    throw new DocumentationError(
      `${at}: the arguments are ${called.join(", ")}, and the table has ${written.join(", ")}`,
    );
  const options = rows.flatMap((row) => /^options\.(\w+)$/.exec(row.name)?.[1] ?? []);
  const known = from.propertiesOf(declared.find((one) => one.name === "options")?.type ?? "");
  if (options.length > 0 && inOrder(options) !== inOrder(known))
    throw new DocumentationError(
      `${at}: the options are ${inOrder(known)}, and the table has ${inOrder(options)}`,
    );
  for (const [index, { type }] of declared.entries()) {
    const row = rows.find((one) => one.name === called[index]);
    const says = row === undefined ? undefined : /^`([^`]+)`$/.exec(row.cells["Type"] ?? "")?.[1];
    // A type with a part that depends on others reads better in the words of the reference.
    const isPlain = /^\w+(?: \| \w+)*$/.test(type) && from.isKnownOutside(type) && type.length > 1;
    if (says !== undefined && isPlain && says !== type)
      throw new DocumentationError(`${row?.at}: the type of ${row?.name} is ${type}, not ${says}`);
  }
}

export interface ReferenceChecks {
  /** A program that compiles only when every type fits. Each line of an error names its row. */
  readonly types: string;
  /** A program that ends with an error when a name, a word or a default doesn't fit. */
  readonly values: string;
  readonly functions: number;
}

export interface ReferencePackage {
  /** What it is called in an app. */
  readonly name: string;
  /** Where it was unpacked. In `parts` stands its code with a file for each of the source, and in `parts/http` what the packages for frameworks share. */
  readonly folder: string;
  readonly declarations: Declarations;
}

/** The packages of the reference. `limits` is what the core returns, and `limiter` what each package for a framework does. */
export interface ReferencePackages {
  readonly core: ReferencePackage;
  readonly express: ReferencePackage;
  readonly fastify: ReferencePackage;
  readonly hono: ReferencePackage;
  readonly nestjs: ReferencePackage;
  readonly nextjs: ReferencePackage;
  readonly postgres: ReferencePackage;
  readonly prometheus: ReferencePackage;
  readonly redis: ReferencePackage;
}

/** Writes the programs that compare the pages of the reference with the packages. */
export function compareReference(
  pages: Readonly<Record<string, string>>,
  packages: ReferencePackages,
): ReferenceChecks {
  const sections = Object.entries(pages).flatMap(([page, text]) => readSections(page, text));
  const types: string[] = [];
  const values: string[] = [];
  const addType = (row: Row, type: string, field: string) =>
    types.push(
      `fits<Same<${type}, ${field}>, "${row.at}: the type of ${row.name} is another one">(true);`,
    );
  const addNames = (at: string, names: readonly string[], type: string, when = "") => {
    const union = names.map((name) => `"${name}"`).join(" | ") || "never";
    types.push(
      `fits<Same<${union}, Extract<keyof (${type}), string>>, "${at}: other names are there${when}">(true);`,
    );
  };
  /** Whether a row says rightly that it has to be written, in a table with defaults. */
  const addRequired = (row: Row, type: string) => {
    // "required if ..." depends on what else is written, which one type can't say.
    if (isRequired(row) && row.cells["Default"] !== "required") return;
    types.push(
      `fits<Same<{} extends Pick<${type}, "${row.name}"> ? true : false, ${!isRequired(row)}>, "${row.at}: ${row.name} is ${isRequired(row) ? "not " : ""}required">(true);`,
    );
  };

  let functions = 0;
  for (const section of sections) {
    const { title, at, rows } = section;
    if (title.endsWith("()")) {
      const declared = findDeclaration(section, packages);
      if (declared === undefined)
        throw new DocumentationError(`${at}: no package has a function ${title}`);
      compareArguments(section, ...declared);
      functions += 1;
    }
    const { options, answer, fields } = documented[title] ?? {};
    const isUnknown =
      (rows["Option"] !== undefined && options === undefined) ||
      (rows["Field"] !== undefined && answer === undefined && fields === undefined);
    if (isUnknown)
      throw new DocumentationError(`${at}: say in scripts/check-reference.ts what ${title} is`);

    if (options !== undefined) {
      const { type, call, settings } = options;
      const written = rows["Option"] ?? [];
      const names = written.map(({ name }) => name);
      addNames(at, names, type);
      if (call !== undefined)
        values.push(`names(${JSON.stringify([at, names]).slice(1, -1)}, (options) => ${call});`);
      for (const row of written) {
        const says = readType(row);
        if (says !== undefined) addType(row, says, `(${type})["${row.name}"]`);
        addRequired(row, type);
        const value = readDefault(row);
        if (value === undefined) continue;
        if (settings === undefined)
          throw new DocumentationError(
            `${row.at}: nothing can compare this default. Say it in words`,
          );
        values.push(
          `same(${JSON.stringify(`${row.at}: the default of ${row.name}`)}, (options) => ${settings}, { ${row.name}: ${value} });`,
        );
      }
    }
    if (fields !== undefined) {
      const written = rows["Field"] ?? [];
      addNames(
        at,
        written.map(({ name }) => name),
        fields,
      );
      for (const row of written) {
        const says = readType(row);
        if (says !== undefined) addType(row, says, `(${fields})["${row.name}"]`);
        if (row.cells["Default"] !== undefined) addRequired(row, fields);
      }
    }
    if (answer !== undefined) compareAnswer(section, answer, { addNames, addType });
    for (const [, constant] of constantsIn(section))
      values.push(
        `words(${JSON.stringify(at)}, "${constant}", ${JSON.stringify(wordsIn(section, constant))});`,
      );
  }

  const missing = Object.keys(documented).filter(
    (name) => !sections.some(({ title }) => title === name),
  );
  if (missing.length > 0)
    throw new DocumentationError(`The reference has no section for ${missing.join(", ")}`);
  const titles = sections.map(({ title }) => title);
  const metrics = sections
    .flatMap(({ rows }) => rows["Metric"] ?? [])
    .map(({ name, cells }) =>
      [name, cells["Kind"]?.toLowerCase(), cells["Labels"]?.replaceAll("`", "")].join(" | "),
    );
  const named = Object.entries(pages).find(([page]) => page.endsWith("README.md"))?.[1] ?? "";
  values.push(
    `everything(${JSON.stringify(titles)}, ${JSON.stringify([...named.matchAll(/`(@?[\w.]+)(?:\(\))?`/g)].map(([, name]) => name))});`,
    `codes(${JSON.stringify(titles.filter((title) => /^[A-Z][A-Z_\d]*$/.test(title)))});`,
    `metrics(${JSON.stringify(metrics)});`,
  );
  return { functions, types: writeTypes(types), values: writeValues(packages, values) };
}

/** On NestJS the limiter comes in four parts, and an app takes each by its name. */
const PARTS_ON_NEST: Readonly<Record<string, { readonly owner: string; readonly method: string }>> =
  {
    "LimiterModule.forRoot": { owner: "NestLimiter.LimiterModule", method: "forRoot" },
    "@Limit": { owner: "LimitDecorator", method: "" },
    "@SkipLimits": { owner: "NestLimiter", method: "SkipLimits" },
    held: { owner: "NestLimiter", method: "held" },
  };

/** Where `limiter` is declared, for the page of each framework that has one. */
const LIMITERS = [
  { page: "/express.md:", framework: "express", type: "ExpressLimiter" },
  { page: "/fastify.md:", framework: "fastify", type: "FastifyLimiter" },
  { page: "/hono.md:", framework: "hono", type: "HonoLimiter" },
  { page: "/nextjs.md:", framework: "nextjs", type: "NextLimiter" },
] as const;

/** The arguments of a function of any package, and the declarations that they come from. */
function findDeclaration(
  { title, at }: Section,
  packages: ReferencePackages,
): [readonly Argument[], Declarations] | undefined {
  const { core, nestjs } = packages;
  const name = title.slice(0, -2);
  const [owner = "", method = ""] = name.split(".");
  const ofNest = PARTS_ON_NEST[name];
  if (ofNest !== undefined) {
    const declared = nestjs.declarations.argumentsOf(ofNest.method, ofNest.owner);
    return declared && [declared, nestjs.declarations];
  }
  const places: [Declarations, string | undefined][] =
    owner === "limits"
      ? [[core.declarations, "Limits"]]
      : owner === "limiter"
        ? LIMITERS.filter(({ page }) => at.includes(page)).map(({ framework, type }) => [
            packages[framework].declarations,
            type,
          ])
        : Object.values(packages).map(({ declarations }) => [declarations, undefined]);
  for (const [declarations, inside] of places) {
    const declared = declarations.argumentsOf(inside === undefined ? name : method, inside);
    if (declared !== undefined) return [declared, declarations];
  }
  return undefined;
}

/** The fields of an answer, whose column "When" says whether they are there when `ok` is `true`. */
function compareAnswer(
  { at, rows }: Section,
  { allowed, refused }: NonNullable<Documented["answer"]>,
  {
    addNames,
    addType,
  }: {
    readonly addNames: (at: string, names: string[], type: string, when: string) => void;
    readonly addType: (row: Row, type: string, field: string) => void;
  },
): void {
  const fields = rows["Field"] ?? [];
  const kinds: Readonly<Record<string, readonly string[]>> = {
    "`ok` is `true`": [allowed],
    "`ok` is `false`": [refused],
    always: [allowed, refused],
  };
  for (const [when, [kind = ""]] of Object.entries(kinds).slice(0, 2)) {
    const there = fields.filter(
      ({ cells }) => cells["When"] === when || cells["When"] === "always",
    );
    addNames(
      at,
      there.map(({ name }) => name),
      kind,
      ` when ${when.replaceAll("`", "")}`,
    );
  }
  for (const row of fields) {
    const of = kinds[row.cells["When"] ?? ""];
    if (of === undefined)
      throw new DocumentationError(`${row.at}: "When" is one of ${Object.keys(kinds).join(", ")}`);
    const says = readType(row);
    const field = of.map((kind) => `NonNullable<(${kind})["${row.name}"]>`).join(" | ");
    if (says !== undefined) addType(row, says, field);
  }
}

const CONSTANT = /\b([A-Z][a-zA-Z]+)\.([A-Z][A-Z_\d]*)\b/g;

const firstCells = ({ rows }: Section) =>
  Object.values(rows)
    .flat()
    .map(({ name }) => name)
    .join(" ");

/** The constants whose words a table lists in its first column. */
const constantsIn = (section: Section) =>
  new Map([...firstCells(section).matchAll(CONSTANT)].map(([, name = ""]) => [name, name]));

const wordsIn = (section: Section, constant: string) => [
  ...new Set(
    [...firstCells(section).matchAll(CONSTANT)].flatMap(([, name, word = ""]) =>
      name === constant ? [word] : [],
    ),
  ),
];

function writeTypes(checks: readonly string[]): string {
  return `import type { ExpressLimiter, ExpressLimiterOptions } from "@limitwell/express";
import type { FastifyLimiter, FastifyLimiterOptions, HeaderStyle } from "@limitwell/fastify";
import type { HonoLimiter, HonoLimiterOptions } from "@limitwell/hono";
import type { NestLimiter, NestLimiterOptions } from "@limitwell/nestjs";
import type { NextLimiter, NextLimiterOptions } from "@limitwell/nextjs";
import type {
  AddressKeyOptions, Allowed, Block, Burst, Decision, Done, Duration, FailureLimit, FailureOptions, HeldOpen,
  LimitDecision, LimitOptions, LimitState, LimitsOptions, MemoryOptions, Notice, NoticeCode, Observer, Outcome,
  OverLimit, Override, QuotaOptions, RateLimit, RateOptions, Reason, Refused, Store, StoreDown, Wait,
} from "limitwell";
import type { PostgresOptions } from "@limitwell/store-postgres";
import type { RedisOptions } from "@limitwell/store-redis";

type AbortSignal = import("limitwell").Held["signal"];
type States = import("limitwell").States<string>;
type Tokens = { a: RateLimit<string, "tokens"> };
// What an option may be, without \`undefined\`, and with every list as one that nobody changes.
type Plain<T> = T extends undefined ? never : T extends readonly (infer Item)[] ? readonly Item[] : T;
type Fits<A, B> = [Plain<A>] extends [Plain<B>] ? true : false;
type Same<A, B> = [Fits<A, B>, Fits<B, A>] extends [true, true] ? true : false;
// The error of the compiler quotes what stands here as Otherwise.
declare function fits<Fits extends boolean, Otherwise extends string>(
  fits: [Fits] extends [true] ? true : Otherwise,
): void;

${checks.join("\n")}
`;
}

function writeValues(
  { core, express, fastify, hono, nestjs, nextjs, postgres, prometheus, redis }: ReferencePackages,
  checks: readonly string[],
): string {
  return `import { inspect } from "node:util";
import { Registry } from "@prometheus-io/client";
import * as fromExpress from "${express.name}";
import * as fromFastify from "${fastify.name}";
import * as fromHono from "${hono.name}";
import * as fromNest from "${nestjs.name}";
import * as fromNext from "${nextjs.name}";
import * as fromPostgres from "${postgres.name}";
import * as fromPrometheus from "${prometheus.name}";
import * as fromCore from "${core.name}";
import * as fromRedis from "${redis.name}";
import { adapterOf } from "${core.name}/adapter";
import { readLimitsOptions } from "${core.folder}/parts/limiter/limits-options.js";
import { readSettings as readAll } from "${core.folder}/parts/limits/limit.js";
import { checkOptions } from "${fastify.folder}/parts/http/requests/options.js";

const { addressKey, concurrency, defineLimits, Every, failures, memory, OverLimit, quota, rate, StoreDown } = fromCore;
const { fastifyLimiter } = fromFastify;
const exported = { ...fromCore, ...fromExpress, ...fromFastify, ...fromHono, ...fromNest, ...fromNext, ...fromPostgres, ...fromPrometheus, ...fromRedis };
const limits = defineLimits({ a: fromCore.rate(1, ${minute}) });
// Which settings were left out doesn't matter here.
const readSettings = (limit) => ({ ...readAll(limit, "a"), defaults: undefined });
/** The ranges of each histogram, as the registry has them. */
const readRanges = (options) => {
  const registry = new Registry();
  fromPrometheus.prometheus(registry, options);
  return registry.getMetricsAsArray().flatMap(({ name, buckets = [] }) => buckets.map((end) => name + " " + end));
};
const wrong = [];

/** Says what one list has and the other doesn't. */
function compare(at, written, known) {
  for (const name of known) if (!written.includes(name)) wrong.push(at + ": " + name + " is missing");
  for (const name of written) if (!known.includes(name)) wrong.push(at + ": there is no " + name);
}

// An option that a function doesn't know makes it name all that it has.
function names(at, written, call) {
  try {
    call({ "no option": true });
    wrong.push(at + ": the function takes any option, so its names can't be compared");
  } catch ({ message }) {
    compare(at, written, message.split("It has ")[1]?.split(", ") ?? []);
  }
}

function same(what, read, options) {
  const show = (value) => inspect(value, { depth: Infinity, sorted: true });
  if (show(read({})) !== show(read(options))) wrong.push(what + " is another one");
}

function words(at, constant, written) {
  compare(at + ": " + constant, written, Object.keys(exported[constant] ?? {}));
}

const codes = (written) => compare("The notices", written, Object.keys(fromCore.NoticeCode));

function metrics(written) {
  const registry = new Registry();
  fromPrometheus.prometheus(registry);
  const known = registry.getMetricsAsArray().map(({ name, type, labelNames }) => [name, type, labelNames.join(", ")].join(" | "));
  compare("The metrics", written, known);
}

/** Every function has an entry, and the first page names everything that the packages export. */
function everything(titles, named) {
  const isFunction = (value) => typeof value === "function" && !/^class\\b/.test(String(value));
  const members = (owner, object) => Object.keys(object).filter((name) => isFunction(object[name])).map((name) => owner + "." + name);
  const functions = [...Object.keys(exported).filter((name) => isFunction(exported[name])), ...members("limits", limits), ...members("limiter", fastifyLimiter(limits)), "limiter", ...members("limiter", fromExpress.expressLimiter(limits)), ...members("limiter", fromHono.honoLimiter(limits)), ...members("limiter", fromNext.nextLimiter(limits)), ${JSON.stringify(Object.keys(PARTS_ON_NEST)).slice(1, -1)}];
  for (const name of functions)
    if (!titles.includes(name + "()") && !titles.includes(name)) wrong.push("The reference has no entry for " + name + "()");
  for (const name of [...Object.keys(exported), ...functions])
    if (!named.includes(name)) wrong.push("The first page of the reference doesn't name " + name);
}

${checks.join("\n")}
if (wrong.length > 0) {
  console.error(wrong.join("\\n"));
  process.exitCode = 1;
}
`;
}
