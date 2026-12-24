import { defineConfig } from "vitest/config";

const packages = `${import.meta.dirname}/packages`;

/**
 * `vitest --mode built` runs the tests of whole packages against what an app installs, which `pnpm test:built` builds
 * first. All others test one file of the source. What a test imports from another file than a way into its package comes
 * from the source in both modes.
 */
export default defineConfig(({ mode }) => {
  const isBuilt = mode === "built";
  const entry = isBuilt ? "dist/index.js" : "src/index.ts";
  return {
    resolve: {
      // Our packages come from beside this file, not through pnpm's links. `pnpm test:mutation` plants
      // its mistakes in a copy of the repository, where those links still lead to the original.
      alias: [
        // Never built by itself, only into the packages that use it. Vitest may ask for a file that it has found once more,
        // by its path, which must not lead to a built one either.
        {
          find: /^(?:@limitwell\/http|.*\/packages\/http\/src\/index\.ts)$/,
          replacement: `${packages}/http/src/index.ts`,
        },
        {
          find: /^(?:@limitwell\/(.+)|(limitwell))$/,
          replacement: `${packages}/$1$2/${entry}`,
        },
        {
          find: /^limitwell\/(.+)$/,
          replacement: `${packages}/limitwell/${isBuilt ? "dist/$1.js" : "src/$1.ts"}`,
        },
        ...(isBuilt
          ? [
              {
                find: /^(.*\/)src\/(index|adapter|store|store-suite)\.ts$/,
                replacement: "$1dist/$2.js",
              },
            ]
          : []),
      ],
    },
    test: {
      include: [isBuilt ? "packages/*/test/**/*.test.ts" : "packages/*/{src,test}/**/*.test.ts"],
      allowOnly: false,
      // For a test that starts a process of its own.
      env: { PACKAGE_ENTRY: entry },
      // This only ends a test that hangs. One that computes a lot takes half a second, and a hundred times as long on a
      // computer with too much to do.
      testTimeout: 60_000,
      // Information for a review, never a gate: `pnpm test:coverage [since]`.
      coverage: { reporter: ["text"] },
    },
  };
});
