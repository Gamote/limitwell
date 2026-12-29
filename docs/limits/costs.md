# Count tokens or credits

Some requests cost more than others. Name what you count, and say what each request costs:

```ts
import { defineLimits, rate } from "limitwell";

const limits = defineLimits({
  perUser: rate(1_000, { minutes: 1 }, { counts: "credits" }),
});

const answer = await limits.take({ perUser: "ada" }, { cost: { credits: 25 } });

if (answer.ok) console.log(`${answer.limits.perUser?.left} credits left`);
```

`"credits"` is a word of your own. TypeScript now asks for the `cost` in every `take`. In a package for a framework, a route without one costs 1, and [your log tells you](../reference/notices.md#cost-unusable).

A cost is rounded up to a whole number, and a request costs at least 1. So count cents rather than euros.

## When you know the cost only afterwards

Start with an estimate, and correct it when the work is done:

<!-- ts
// model.ts
export declare function askModel(question: string): Promise<{ text: string; tokens: number }>;
-->

```ts
import { defineLimits, rate } from "limitwell";
import { askModel } from "./model.ts";

const limits = defineLimits({
  perUser: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
});

const answer = await limits.run(
  { perUser: "ada" },
  async (held) => {
    const reply = await askModel("Why is the sky blue?");
    held.setCost({ tokens: reply.tokens });
    return reply.text;
  },
  { cost: { tokens: 2_000 } },
);

if (answer.ok) console.log(answer.value);
```

`run` gives your function a `held`, and `held.setCost` replaces the estimate.

Estimate the most that one request can cost. With an estimate that is too low, several requests get through at once, and together they go over the limit.

If the work fails before `setCost`, the estimate counts. When a failed call costs you nothing, say so with `held.setCost({ tokens: 0 })`.

## A request that is too big

A request that costs more than the whole limit can never pass, and `answer.canRetry` says so with `false`. Cut it into smaller pieces, or raise the number: 1,000 a minute can become 60,000 an hour.

## Go further

- [Limit an AI chat](../guides/limit-an-ai-chat.md) that streams its answers
- [Limit uploads and downloads](../guides/limit-uploads-and-downloads.md) by their size
- [See what else you can do](../reference/calls.md#what-you-hold) while work is running
