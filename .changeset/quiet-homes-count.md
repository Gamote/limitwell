---
"@limitwell/fastify": patch
"@limitwell/nestjs": patch
---

An app that counts IPv6 by another prefix, such as `addressKey(request.ip, { ipv6Prefix: 56 })`, is counted by that one also when the body of a request was sent on to another server before a limit on open work is asked. Such a request counted by its /64 until now. The plan of its caller stays as well.
