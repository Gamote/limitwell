# How it works

You can use Limitwell without this page. It shows why a limit holds when many requests come at once, when callers leave, or when the store goes away.

## One step for everything

When a request comes, Limitwell looks at the count, decides, and writes the new count, all in one step. Nothing comes in between, so two requests at the same moment never both take the last place.

A shared store does the whole step by itself, so it holds for two servers as well. In Redis, for example, it's a small program that Redis runs as a whole. When a caller is over a rate, your server remembers that for up to a second and refuses by itself, so most of a flood never reaches the store.

[Several limits](limits/several-limits.md) are decided in the same step. The request counts at all of them or at none.

## A rate remembers when

A counter that starts from zero every minute has a gap. Someone can use it up at the end of one minute and again at the start of the next, and twice the number gets through within seconds.

Limitwell remembers when each request came, and counts it until it's a full minute old. So [the number holds](limits/rate.md#what-the-number-means) in any minute, wherever you start.

Only a [quota](limits/quota.md) starts from zero, since that is what people mean by "10,000 a month".

## Slow work keeps its place

Suppose Ada starts an export and closes the page after a second. Her request is over, but your database keeps working for a minute. If her place were free at once, she could start one export after the other, and all would run together.

So a place is free only when [the work itself has ended](limits/concurrency.md).

If a server dies, nobody is left to give its places back. In a shared store, a place therefore lasts 30 seconds, and the server renews it for as long as the work runs.

## A guess counts before it's wrong

You know that a password is wrong only after you have checked it. Meanwhile, a thousand more guesses could be on their way.

So every attempt takes a place at first. A right password gives it back, and a wrong one [stays counted](limits/failures.md#many-attempts-at-once).

## A lost message counts once

A connection can break before the store has answered, and the client of your store may then send the request again. It comes under the same ID, so the store can tell whether it has counted it already.

[Guarantees](reference/guarantees.md) says all of this in its exact form, and also what Limitwell can't do.
