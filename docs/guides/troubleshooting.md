# Troubleshooting

Look into your log first. For most mistakes, Limitwell writes [a sentence with what to do](../reference/notices.md).

Then print what your limits really are, with `console.log(limits.explain())`. On Fastify and in NestJS, do that once your app listens, and you see [the limits of each route](../reference/calls.md#limitsexplain) too.

## Everyone is refused at the same time

All your visitors probably count as one. Behind a proxy, each request seems to come from the proxy. Get [the visitor's real address](identify-callers.md#ip-addresses).

If you count by user, the user may not be known yet when you check the limit. The log says `CALLER_MISSING`. Check it after you have found them.

## Nobody is refused

| Reason                                    | What to do                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------------- |
| Nobody looks at `answer.ok`               | Write `if (!answer.ok)`. The log says `ANSWER_NOT_READ`                    |
| `defineLimits` is called for each request | Call it once, when your app starts                                         |
| Several servers count alone               | Give them [a store that they share](../stores/README.md)                   |
| Callers choose their own name             | Check [a key](identify-callers.md#api-keys) before you count by it         |
| Visitors make up their address            | Trust [only your proxy](identify-callers.md#ip-addresses)                  |
| The limit only reports                    | Look for `LOG_ONLY` and for [`override`](change-limits-in-an-emergency.md) |

## Someone is refused who never sends too much

They probably send everything at once, such as with a job at the start of each minute. The last batch can still count when the next one comes, and with large numbers it always does, so that every second one is refused. [Make the period a little shorter](offer-plans.md#if-you-promise-a-number).

## People with the right password are refused

With `failures(5, …)`, only 5 attempts of one caller are checked at a time. The others wait, and are refused after 2 seconds. If many people sign in from one address, [let them wait longer](protect-a-login.md#when-many-people-sign-in-at-once).

Put such a limit only around the check of a password or a key. Around a whole request, a few slow ones take all its places, although nothing has failed.

## A place isn't given back

The work is still running. If its caller has left, [stop it with a signal](../limits/concurrency.md#stop-when-the-caller-leaves).

If you use `hold`, look for a way out of your code without `end()`. Put it into `finally`.

## More get through than the limit says

With a [`burst`](../limits/rate.md#let-people-come-back-sooner), more can pass in one period. While the store is away, each server counts alone. When you change a number, everyone [can start at zero](../reference/settings.md#size) once. [Guarantees](../reference/guarantees.md#when-a-limit-is-looser) has the whole list.

## Your platform restarts the app

Its health check is probably refused. [Leave that route out](go-to-production.md#leave-health-checks-out).

## A page shows a network error instead of a 429

A browser hides an answer from another website that has no CORS headers. Add them to your refusals too.

## Requests take half a second longer

Your [store](../stores/README.md) doesn't answer, and each request waits for it. After a few of them, Limitwell leaves the store alone for some seconds. The log says `STORE_DOWN`.

## Your app doesn't start

The error, a `LimitError`, says what is wrong and what to write instead. Usually it's a number or a name that can't be used, or two sets of limits with [the same name](../stores/redis.md#several-sets-of-limits).

## Your script doesn't end

Limitwell keeps no program running, but an open connection to your store does. Close your client, such as with `client.quit()` for Redis, or `pool.end()` for Postgres.
