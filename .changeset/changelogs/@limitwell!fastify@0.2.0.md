## 0.2.0

### Minor Changes

- New names. `fastifyLimiter()` makes the limiter that you register, in place of `fastifyLimits()`. A route without limits takes `limiter.skip`, in place of `none`. The types are `FastifyLimiter` and `FastifyLimiterOptions`.

- `ip` is gone. Write `(request) => addressKey(request.ip)`, with `addressKey` from `limitwell`. The warnings about a wrong `trustProxy` come for that too, and a new one tells you when your visitors come through Cloudflare but another address than theirs is counted.

### Patch Changes

- TypeScript projects with `"module": "commonjs"`, as NestJS made them for years, find the types.

- Two notices say more: `CALLER_MISSING` that the object which names the caller has no `id`, and `PROXY_NOT_TRUSTED` where the address of your proxy stands.

- A `refuse` that rejects without an error, as `Promise.reject()` does, lets nobody through any more. The warnings about a proxy come also when you count by `request.ip` as it is. With several sets of limits on one route, what the route says of itself, such as `runWhenCallerLeft`, holds for all of them.
