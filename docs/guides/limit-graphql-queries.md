# Limit GraphQL queries

One GraphQL query asks for a single name, and the next one for a hundred products with a hundred reviews each. So give every user a number of points, and let each query [cost](../limits/costs.md) as many as it asks for.

## Count points

[`graphql-query-complexity`](https://github.com/slicknode/graphql-query-complexity) works out the cost before the query runs:

```sh
pnpm add limitwell graphql-query-complexity
```

```ts
// points.ts
import { type DocumentNode, GraphQLError, type GraphQLSchema } from "graphql";
import { type ComplexityEstimator, getComplexity, simpleEstimator } from "graphql-query-complexity";
import { defineLimits, rate } from "limitwell";

export const limits = defineLimits({
  perUser: rate(10_000, { minutes: 1 }, { counts: "points" }),
});

/** What a list costs: for each thing in it one point, and what the query asks about it. */
const lists: ComplexityEstimator = ({ field, args: { first, last }, childComplexity }) => {
  if (!field.args.some(({ name }) => name === "first" || name === "last")) return undefined;
  if (first < 0 || last < 0) throw new Error("A list can't have fewer than 0 things");
  const size = Math.max(first ?? 0, last ?? 0) || 20; // as many as you send if nobody says
  return size * (1 + childComplexity);
};

interface Query {
  schema: GraphQLSchema;
  document: DocumentNode;
  variables?: Record<string, unknown> | null | undefined;
  operationName?: string | null | undefined;
}

/** Throws if the query costs more points than the user has left. */
export async function charge(userId: string, query: Query): Promise<void> {
  const answer = await limits.take({ perUser: userId }, { cost: { points: pointsOf(query) } });
  if (answer.ok) return;

  // More than a user ever has, so waiting doesn't help
  if (!answer.canRetry) throw refusal(400, "TOO_EXPENSIVE", "Ask for less in one query");
  const { retryAfterSeconds } = answer;
  throw refusal(429, "RATE_LIMITED", "Too many points used", { retryAfterSeconds });
}

function pointsOf({ schema, document, variables, operationName }: Query): number {
  try {
    return getComplexity({
      schema,
      query: document,
      variables: variables ?? {},
      ...(operationName && { operationName }),
      estimators: [lists, simpleEstimator({ defaultComplexity: 1 })],
    });
  } catch (error) {
    // Such as a variable of the wrong type
    throw refusal(400, "BAD_USER_INPUT", (error as Error).message);
  }
}

function refusal(status: number, code: string, message: string, more = {}): GraphQLError {
  return new GraphQLError(message, { extensions: { code, ...more, http: { status } } });
}
```

A field costs one point. A list costs, for each thing in it, one point and whatever the query asks about that thing:

| In the query                             | Points                  |
| ---------------------------------------- | ----------------------- |
| `reviews(first: 10) { text }`            | 10 × (1 + 1) = 20       |
| `products(first: 20) { name reviews … }` | 20 × (1 + 1 + 20) = 440 |

A hundred products with a hundred reviews each cost 20,200. Nobody has that many here, so this query is always refused.

## Connect it

Your server calls `charge` when it has read and checked the query, and before any resolver runs. `userId` is [who asks](identify-callers.md). Your server's `context` function takes it from the session.

### Apollo Server

<!-- ts
declare const typeDefs: string;
-->
```ts
import { ApolloServer } from "@apollo/server";
import { charge } from "./points.ts";

const server = new ApolloServer<{ userId: string }>({
  typeDefs,
  plugins: [
    {
      async requestDidStart() {
        return {
          async didResolveOperation({ schema, document, request, operationName, contextValue }) {
            const { variables } = request;
            await charge(contextValue.userId, { schema, document, variables, operationName });
          },
        };
      },
    },
  ],
});
```

In NestJS, give the same plugin to `GraphQLModule.forRoot()`, in `plugins`. It runs before your guards, so find the user in the `context` function.

### GraphQL Yoga

<!-- ts
import type { GraphQLSchema } from "graphql";
declare const schema: GraphQLSchema;
declare function findUser(request: Request): Promise<string>;
-->
```ts
import { createYoga, type Plugin } from "graphql-yoga";
import { charge } from "./points.ts";

const limitPoints: Plugin<{ userId: string }> = {
  async onExecute({ args }) {
    const { contextValue, schema, document, variableValues: variables, operationName } = args;
    await charge(contextValue.userId, { schema, document, variables, operationName });
  },
};

const yoga = createYoga({
  schema,
  context: async ({ request }) => ({ userId: await findUser(request) }),
  plugins: [limitPoints],
});
```

### Mercurius, for Fastify

<!-- ts
import type { FastifyInstance, FastifyRequest } from "fastify";
declare const app: FastifyInstance;
declare const schema: string;
declare function findUser(request: FastifyRequest): Promise<string>;
-->
```ts
import mercurius from "mercurius";
import { charge } from "./points.ts";

declare module "mercurius" {
  interface MercuriusContext {
    userId: string;
  }
}

await app.register(mercurius, {
  schema,
  context: async (request) => ({ userId: await findUser(request) }),
});

app.graphql.addHook("preExecution", async (schema, document, context, variables) => {
  await charge(context.userId, { schema, document, variables }).catch((error) => {
    const { http, ...extensions } = error.extensions;
    throw new mercurius.ErrorWithProps(error.message, extensions, http.status);
  });
});
```

Mercurius doesn't tell the hook which operation of a document runs. So send only one in each request, as clients do.

## What a refused user gets

```json
{
  "errors": [
    {
      "message": "Too many points used",
      "extensions": { "code": "RATE_LIMITED", "retryAfterSeconds": 34 }
    }
  ]
}
```

The status is 429. A query that costs more than the whole limit gets 400 with `TOO_EXPENSIVE`, since waiting doesn't help.

## A login in GraphQL

One request can contain a hundred sign-ins. So call [`signIn`](protect-a-login.md) in the resolver, where each of them counts, and not once for the request.

## Before you ship

- Give every list in your schema a size, such as `first: Int = 20`, also in your interfaces. A list without one costs as much as a single thing, however long it is.
- Let your resolvers never hand out more than your largest page, or more than was asked for.
- If your lists use another word, such as `limit`, look for that in `lists`.
- Keep [a limit for requests](../README.md#frameworks) in front of your server. It takes time to read a query, and one with a mistake or too many points costs nothing here.
- Switch introspection off in production, where Apollo Server does it by itself. It costs few points, and the answer can be megabytes.
- Subscriptions don't come by here. In GraphQL Yoga, call `charge` in `onSubscribe` too. It counts once, however many events follow, so also [limit how many a user has open](../frameworks/websockets.md).
- [Watch first, and then refuse](pick-a-number.md), since you don't know yet how many points your users need. Every field counts, also the `__typename` that many clients add.

## Go further

- Give a slow field [a number of its own](https://github.com/slicknode/graphql-query-complexity/blob/master/src/estimators/fieldExtensions/README.md), with `fieldExtensionsEstimator()` between the two others
- [Offer plans](offer-plans.md) with more points
- [Keep the counts in Redis or Postgres](../stores/README.md) if you have several servers
