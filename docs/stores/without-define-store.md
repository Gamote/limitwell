# A store without `defineStore()`

Some places can count by themselves, as Redis does with its scripts. For them you can write all methods of a store yourself. It is much more work, so begin with [`defineStore()`](another-store.md) if you can.

| Method    | What it does                                                               |
| --------- | -------------------------------------------------------------------------- |
| `check`   | Decides all limits of one request together, and counts it if all have room |
| `finish`  | Ends running work, and corrects a cost                                     |
| `renew`   | Says that work is still running                                            |
| `pause`   | Closes a `rate` for a while                                                |
| `inspect` | Says what is left, and counts nothing                                      |
| `reset`   | Forgets a caller                                                           |

Three more are for stores that need them. `defineStore()` takes them as well:

| Name          | What it does                                                                        |
| ------------- | ----------------------------------------------------------------------------------- |
| `keptIn`      | Names the client and the place there, if two of your stores can use the same counts |
| `findNotices` | Says what an app should know, such as that all counts were lost                     |
| `onNotice`    | Gets a function that you call with what the store finds out by itself               |

The type is `Store`, and the comments on it hold every rule. They can change with a new version of Limitwell, so run the [tests](another-store.md#test-it) again after each update. The rules by which `memory()` counts are in [`counting`](https://github.com/Gamote/limitwell/tree/main/packages/limitwell/src/counting).

If your store stands around another one, such as `redis()`, hand on all three of it. Without `keptIn`, two sets of limits with one name would count together, and Limitwell couldn't notice it.

## When a server is gone

Running work holds a place, and so does an attempt until you know whether it failed. If the server stops, nobody gives these places back. So end each one by itself, `placeLastsMs` after its `check` or its last `renew`. At a limit on `failures`, it counts as a failure from that moment on.

## When a call arrives twice

A client may send a call again when its connection broke before the answer. So `check`, `finish`, `pause` and `reset` each have a `process` and a `number`. Keep both for `REMEMBER_CALLS_MS`, which is two minutes, together with your answer. When they come again, answer the same and change nothing. Only a `check` that you refused is decided anew.

## When calls overtake each other

`renew` with `putBack` asks you to write a place again if you don't have it. Limitwell sends it for running work every time, also when nothing was lost. Over a pool of connections, it can arrive before the `check` of the same work. So look in `check` whether the place is there already. If it is, don't add its units again, and answer as always.

A `check` can also arrive after the `finish` of its work. You don't have to remember that: Limitwell ends the place once more.

## When requests wait on several servers

Those who wait at a `concurrency` limit stand in a line on their own server, and each line asks your store by itself. So a busy server can keep the places for its own line, while somebody waits longer on another one.

If you want whoever came first to go first, each limit says in `waitedMs` how long ago a waiting request came. Keep the free places for the longest of them, also while there are fewer than it needs. But keep them for two seconds after its last look at most, since its server may be gone. With `lookAgainMs` you say when a line should look again. You can leave both out. The tests check that a store keeps no place for good, and not in which order it lets requests in.

## Two stores on the same counts

If you call `defineLimits` twice, each set needs a [name](redis.md#several-sets-of-limits) of its own, and Limitwell notices when two sets with one name share a store. If you make a new store for each, as with `sqlite(db)` twice, it can't know that both use the same table. Tell it with one more line in `defineStore`:

<!-- ts
import type { DatabaseSync } from "node:sqlite";
import { defineStore } from "limitwell/store";
declare const db: DatabaseSync;
-->
```ts
export const store = defineStore({
  name: "SQLite",
  change() {}, // as above
  keptIn: () => ({ client: db, name: "counts" }),
});
```

`client` is the object that both share, and `name` the table there.

## Test it

The [tests](another-store.md#test-it) are the same as for every other store, and so is [what they can't see](another-store.md#what-the-tests-cant-see). Check two more things yourself:

- When the store is full, the counts that matter least go first
- While nothing can be written, `check` throws, also if the store can still read. That is how Limitwell finds out whether the store is back

If the counts of your store end with its process, write `shared: false` beside `stores`. Then one store is enough, and the tests leave out what only a shared store has to do.

## What `limitwell/store` has for you

| Name                | When you need it                                              |
| ------------------- | ------------------------------------------------------------- |
| `defineStore`       | To make a store out of one function                           |
| `NoConnection`      | To say that the connection is lost                            |
| `NEVER`             | As the wait of a request that can never fit                   |
| `REMEMBER_CALLS_MS` | For how long a store remembers a call                         |
| `readOptions`       | To refuse a misspelt option of your store, with a clear error |
| `describe`          | To show a wrong value in an error                             |
| `describeThrown`    | To show in one line what was thrown                           |

It also has the types of everything that a store gets and answers.
