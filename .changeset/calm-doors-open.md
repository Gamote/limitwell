---
"limitwell": patch
---

`limits.run()` takes work that answers `undefined` for a failure: `failed: (user) => user === undefined` compiles without naming a type.
