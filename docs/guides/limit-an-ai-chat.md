# Limit an AI chat

A question to an AI model costs money, and nobody knows how much until the answer is complete. So count tokens instead of requests, and limit how many answers a user gets at once:

<!-- ts
// model.ts
interface Piece {
  text: string;
  tokensSoFar: number;
}
export declare function askModel(question: string, signal: AbortSignal): AsyncIterable<Piece>;
-->

```ts
// chat.ts
import { concurrency, defineLimits, rate } from "limitwell";
import { askModel } from "./model.ts";

export const limits = defineLimits({
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
  chats: concurrency(2),
});

export function chat(
  userId: string,
  question: string,
  send: (text: string) => void,
  signal: AbortSignal,
) {
  return limits.run(
    { tokens: userId, chats: userId },
    async (held) => {
      for await (const piece of askModel(question, held.signal)) {
        held.setCost({ tokens: piece.tokensSoFar });
        send(piece.text);
      }
    },
    { cost: { tokens: 4_000 }, signal },
  );
}
```

`send` writes to your response, and `signal` says that the user has left. If `chat` answers with `ok: false`, nothing was sent, and you can still answer with status 429.

The `cost` is an estimate for the question and its answer, and it counts until the real one is known. Limit the length of both, so that no request costs more.

Call `setCost` inside the loop, because many users leave in the middle. The signal then stops the model, and only what they got is counted. `chat` throws the error of the stopped model, so catch it in your route.

## Return a stream

Some frameworks want a `Response` before the work begins. With the packages for [Hono](../frameworks/hono.md#streams) and [Next.js](../frameworks/nextjs.md#streams), the limiter at the route takes the place and gives it back, and your loop calls `limiter.held()`. Elsewhere the loop stays the same, with `hold` before it and `end` after it:

<!-- ts
import { limits } from "./chat.ts";
import { askModel } from "./model.ts";
-->
```ts
export async function answer(userId: string, question: string, signal: AbortSignal) {
  const held = await limits.hold(
    { tokens: userId, chats: userId },
    { cost: { tokens: 4_000 }, signal },
  );
  if (!held.ok) return Response.json({ message: "Too many questions" }, { status: 429 });

  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const piece of askModel(question, held.signal)) {
          held.setCost({ tokens: piece.tokensSoFar });
          controller.enqueue(piece.text);
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      } finally {
        await held.end();
      }
    },
  });
  return new Response(stream.pipeThrough(new TextEncoderStream()));
}
```

## If your model names the cost only at the end

Call `setCost` once, after the last piece. For whoever leaves before that, the whole estimate counts, so nobody reads a long answer for free.

If the model fails before its first word, the estimate counts too. When that costs you nothing, catch the error and call `held.setCost({ tokens: 0 })`.

## Set a budget for a month

20,000 tokens a minute can become more than 800 million a month. Add a quota:

<!-- ts
import { concurrency, defineLimits, Every, quota, rate, StoreDown } from "limitwell";
export { limits };
-->
```ts
const limits = defineLimits({
  tokens: rate(20_000, { minutes: 1 }, { counts: "tokens" }),
  tokensPerMonth: quota(2_000_000, Every.MONTH, {
    counts: "tokens",
    whenStoreDown: StoreDown.REFUSE,
  }),
  chats: concurrency(2),
});
```

Name `tokensPerMonth` in `run` as well. One `cost` and one `setCost` count for both. Keep it in [a store that outlives your app](../stores/README.md). While that store is away, this budget refuses, since an answer that nobody counts costs you money.

## Go further

- [Share a line fairly](../limits/waiting.md#when-everyone-shares-the-line), if your model takes only so many answers at once
- [Call another API](call-another-api.md) that answers with 429 when you are too fast
- [Offer plans](offer-plans.md) with more tokens for those who pay
