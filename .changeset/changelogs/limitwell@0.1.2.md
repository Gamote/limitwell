## 0.1.2

### Patch Changes

- `change` of `defineStore()` also gets `deadlineMs`, the longest that a request waits in milliseconds, for a database that can end a step by itself. A `deadline` of more than a day is refused when your app starts: with one of a month, the store counted nothing. And a corrected cost that is enormous for its limit is saved like every other.

- A store of `defineStore()` sends requests that wait for the same count to the database together, and no longer one after the other. At most ten calls of `change` run at the same time, so a pool of ten connections is enough.
