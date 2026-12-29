---
"@limitwell/fastify": minor
---

New names. `fastifyLimiter()` makes the limiter that you register, in place of `fastifyLimits()`. A route without limits takes `limiter.skip`, in place of `none`. The types are `FastifyLimiter` and `FastifyLimiterOptions`.
