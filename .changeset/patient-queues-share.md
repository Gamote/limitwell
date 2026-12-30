---
"limitwell": patch
---

A store of `defineStore()` sends requests that wait for the same count to the database together, and no longer one after the other. At most ten calls of `change` run at the same time, so a pool of ten connections is enough.
