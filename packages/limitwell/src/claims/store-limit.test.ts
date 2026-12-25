import { expect, it } from "vitest";
import { Every } from "../limits/choices.js";
import { concurrency } from "../limits/concurrency.js";
import { failures } from "../limits/failures.js";
import { type Limit, readSettings } from "../limits/limit.js";
import { quota } from "../limits/quota.js";
import { rate } from "../limits/rate.js";
import { storeLimit } from "./store-limit.js";

const kinds: readonly Limit[] = [
  rate(3, { hours: 1 }),
  rate(3, { minutes: 50 }),
  rate(3, { hours: 1 }, { burst: 3 }),
  failures(3, { hours: 1 }),
  failures(3, { minutes: 50 }),
  failures(3, { hours: 1 }, { burst: 3 }),
  concurrency(3),
  quota(3, Every.MONTH),
];
/** Where the periods of a quota begin: on the usual day, on one of the month, and on one of the year. */
const beginnings = [undefined, "31", "1-31"];

/** The keys of this caller when `signIns` is a limit of each kind. In memory a caller's own name is a part of them. */
function makeKeys(caller: string): readonly string[] {
  return kinds.flatMap((limit) => {
    const settings = readSettings(limit, "signIns");
    const at = { limiter: "a", name: "signIns", settings, caller };
    return (settings.calendar === undefined ? [undefined] : beginnings).map(
      (beginning) => storeLimit({ ...at, beginning }, { size: 3 }, 1, true).key,
    );
  });
}

/** Whatever stands between any two colons of a key, as somebody could call themselves who wants the count of another. */
function imitate(key: string): readonly string[] {
  const parts = key.split(":");
  return parts.flatMap((_, from) =>
    parts.slice(from).map((_, more) => parts.slice(from, from + more + 1).join(":")),
  );
}

it("says in the key on which day a quota begins, and nothing where that is the usual one", () => {
  expect(makeKeys("ada").slice(-3)).toEqual([
    "a:signIns:ada!MONTH@UTC:QUOTA",
    "a:signIns:ada!MONTH@UTC@31:QUOTA",
    "a:signIns:ada!MONTH@UTC@1-31:QUOTA",
  ]);
});

it("gives every caller at every kind of limit a key of their own, whatever they are called", () => {
  const callers = [...new Set(makeKeys("ada").flatMap(imitate))];
  const keys = callers.flatMap(makeKeys);
  expect(callers.length).toBeGreaterThan(20);
  expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([]);
});
