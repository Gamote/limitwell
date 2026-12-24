import { readFileSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "rolldown";
import { dts } from "rolldown-plugin-dts";

interface Manifest {
  readonly exports: Readonly<Record<string, string | { readonly development: string }>>;
}

const { exports }: Manifest = JSON.parse(readFileSync("package.json", "utf8"));
const waysIn = Object.values(exports).flatMap((way) =>
  typeof way === "string" ? [] : [way.development],
);

/**
 * Builds the package in whose folder it runs, as one file for each way into it and one for what they share, with its
 * declarations beside it. An app starts faster with these than with a file for each of ours.
 */
export default defineConfig({
  input: Object.fromEntries(waysIn.map((file) => [path.basename(file, ".ts"), file])),
  // Whatever has a name stays an import, also another package of ours. A copy of it would be a second one in the app. Only
  // what the packages for frameworks share is built into each of them, since it is never published.
  external: /^(?!@limitwell\/http$)[^./](?!:[/\\])/,
  // Reads each file in the project of its own package, also those that the packages for frameworks share.
  plugins: [dts({ tsgo: { vfs: true } })],
  // Not for Node alone: the code runs on other platforms too.
  platform: "neutral",
  // The same as `target` in tsconfig.json, which only the compiler obeys.
  transform: { target: "es2024" },
  // Or each script for Redis would stand where it is used, on a single line.
  optimization: { inlineConst: false },
  // Or the declarations would load modules of Node for types that no app sees.
  treeshake: { moduleSideEffects: [{ external: true, sideEffects: false }] },
  output: {
    dir: "dist",
    chunkFileNames: ({ name }) => (name.endsWith(".d") ? "shared.d.ts" : "shared.js"),
    // Or what only some of the ways share would get a file for each such group of them.
    codeSplitting: {
      groups: [{ name: (id) => (id.endsWith(".d.ts") ? "shared.d" : "shared"), minShareCount: 2 }],
    },
    minifyInternalExports: false,
    sourcemap: true,
  },
});
