# Contributing

## Set up

You need [Node](https://nodejs.org), in the version of `.nvmrc`, and [pnpm](https://pnpm.io). The tests also ask a real Redis or Valkey, which they start and stop themselves: `brew install redis` on macOS, `apt install redis-server` on Debian and Ubuntu. A Postgres they start in [Docker](https://docs.docker.com/get-started/get-docker/), or you name one that is there already in `LIMITWELL_POSTGRES_URL`. Without these, only the tests in `packages/store-redis/test/` and `packages/store-postgres/test/` fail.

```sh
pnpm install
pnpm check
```

`pnpm check` runs everything: types, format, tests, the examples in the documentation, and the built packages. A change is ready when it passes. [AGENTS.md](AGENTS.md) lists the other commands.

## Find your way

| Folder                         | What is in it                                                 |
| ------------------------------ | ------------------------------------------------------------- |
| `packages/limitwell/`          | The core with the memory store. It needs no other package.    |
| `packages/store-redis/`        | The store for Redis and Valkey                                |
| `packages/store-postgres/`     | The store for Postgres                                        |
| `packages/fastify/`            | The plugin for Fastify                                        |
| `packages/express/`            | The middleware for Express                                    |
| `packages/hono/`               | The middleware for Hono                                       |
| `packages/nestjs/`             | The module and the decorators for NestJS                      |
| `packages/nextjs/`             | The limiter for the App Router of Next.js                     |
| `packages/http/`               | What all web frameworks share. It is built into each of them. |
| `packages/metrics-prometheus/` | The metrics for Prometheus                                    |
| `packages/tests/`              | Tests that use several packages. It isn't published.          |
| `docs/`                        | The documentation of all packages                             |

A test of one file is next to that file, and the tests of a whole package are in its folder `test/`. Inside `src/`, a folder imports only from those that stand above it in `scripts/no-backward-imports.ts`.

### The way of a request

This happens in `packages/limitwell/src/` when an app calls `limits.take({ perUser: "ada" })`:

1. `limiter/` has what an app calls. It hands the question to `deciding/`, which leads it through everything that follows.
2. `claims/` turns it into a claim, with a part for each limit: the key of the caller there, the size and the cost.
3. `stores/` sends the claim to the store as one check, waits for the answer until the deadline, and knows when the store is away.
4. The store finds the counts and decides by the rules in `counting/`. The store for Redis has the same rules in Lua, in `packages/store-redis/src/scripts/`.
5. `claims/` reads from the answers whether the claim passes, waits or is refused.
6. A claim that waits stands in a line in `waiting/`, which asks again when there may be room.
7. With `run` and `hold`, `work/` renews the places of the work while it runs, and gives them back when it ends.
8. `reports/` has the answer that the app gets, the notices for its log, and what an observer hears.

A call that asks one plain `rate` over `memory()`, and nothing else, takes a shorter way: `takeOne` in `deciding/`. With a framework, `packages/http/src/routes/` knows the limits of each route, and `packages/http/src/requests/` leads a request past them.

### The words in the code

| Word         | What it means                                                              |
| ------------ | -------------------------------------------------------------------------- |
| caller       | Whoever is counted at a limit: a user, an address or everyone              |
| claim        | What one call of `take`, `run` or `hold` asks for, until it has its answer |
| check        | One question to a store, about all limits of a claim                       |
| count        | What a store keeps for one caller at one limit                             |
| charge       | What a call has used up from those counts. A real cost corrects it later.  |
| place        | What running work or an attempt holds at a limit until it ends             |
| running work | What `run` or `hold` let in and hasn't ended, also where it holds no place |
| line         | Everyone waiting at one limit                                              |
| here, away   | While the store is away, each process counts here, in its own memory       |
| at a pace    | The used amount comes back bit by bit, not all at once                     |

## Make a change

Please keep a pull request to one thing, and add a test for it. For a bug, write the test first and see it fail.

If your change affects a published package, run `pnpm change` and commit the file it writes. It asks which packages you changed and for a sentence about it, which ends up in their changelog. `packages/http` isn't published, so for a change there, name the packages for web frameworks.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), with the package as the scope: `fix(fastify): …`, or `core` for `packages/limitwell/`.
