import path from "node:path";

/** Where pnpm keeps what the app imports. */
const root = path.join(import.meta.dirname, "../../../..");

export default {
  // Or `next dev` writes files into this folder.
  agentRules: false,
  turbopack: { root },
  outputFileTracingRoot: root,
  experimental: { agentUpgrade: false, authInterrupts: true },
  // In development the app runs on the source of our packages.
  transpilePackages: ["limitwell", "@limitwell/nextjs", "@limitwell/http"],
  webpack: (config) => {
    config.resolve.extensionAlias = { ".js": [".ts", ".js"] };
    return config;
  },
};
