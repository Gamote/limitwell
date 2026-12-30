# Working on Limitwell

Limitwell limits what each caller of an app may do: how many requests in which time, how many at the same moment, and how many failed attempts. Each folder in `packages/` is a package of its own. Two of them are never published: `packages/http` holds what the packages for web frameworks share, and is built into each of them, and `packages/tests` holds the tests that use several.

## Setup

```
nvm use        Node 26, per .nvmrc
pnpm install

A Redis or Valkey, which the tests start themselves:
  macOS: brew install redis        Debian, Ubuntu: apt install redis-server

Docker, in which the tests start a Postgres, or the URL of one in LIMITWELL_POSTGRES_URL
```

## Commands

```
Before you finish
  pnpm check                   everything marked * below, plus the docs and the built packages

Tests
  pnpm test *                  every test
  pnpm test:built *            the tests of whole packages, against the files that an app installs
  pnpm test:changed            only the tests your change affects
  pnpm test:coverage [since]   the lines no test runs, in the files changed since a commit or branch
  pnpm test:mutation <file>    the small mistakes in a file that no test notices

Code
  pnpm typecheck *             the types
  pnpm format                  fixes formatting and simple lint problems
  pnpm format:check *          the same check, without changing anything
```

A change is ready when `pnpm check` passes.
