---
"@limitwell/fastify": minor
---

`ip` is gone. Write `(request) => addressKey(request.ip)`, with `addressKey` from `limitwell`. The warnings about a wrong `trustProxy` come for that too, and a new one tells you when your visitors come through Cloudflare but another address than theirs is counted.
