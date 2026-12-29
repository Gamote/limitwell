## 0.1.1

### Patch Changes

- `limits.run()` takes work that answers `undefined` for a failure: `failed: (user) => user === undefined` compiles without naming a type.

- On Deno, limits in memory work without the permission to read `NODE_ENV`, where the first request failed before. On Cloudflare Workers, `MEMORY_IN_PRODUCTION` says that every copy of an app counts alone there, and names Cloudflare's own limits.

- TypeScript projects with `"module": "commonjs"`, as NestJS made them for years, find the types.

- Two notices say more: `CALLER_MISSING` that the object which names the caller has no `id`, and `PROXY_NOT_TRUSTED` where the address of your proxy stands.
