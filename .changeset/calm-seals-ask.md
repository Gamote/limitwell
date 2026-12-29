---
"limitwell": patch
---

On Deno, limits in memory work without the permission to read `NODE_ENV`, where the first request failed before. On Cloudflare Workers, `MEMORY_IN_PRODUCTION` says that every copy of an app counts alone there, and names Cloudflare's own limits.
