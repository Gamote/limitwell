import { expect, it } from "vitest";
import type { InList } from "../linked-list.js";
import { createRandom } from "../suite/random.js";
import { BySecond } from "./by-second.js";

interface Item extends InList<Item> {
  second: number;
}

/** What comes first in a plain list: the earliest second, and in it whoever was added first. */
function findFirst(items: readonly Item[]): Item | undefined {
  return items.reduce<Item | undefined>(
    (first, item) => (first === undefined || item.second < first.second ? item : first),
    undefined,
  );
}

it.each([3, 50, 5000])(
  "gives the earliest first, whatever was removed, over %i seconds",
  (seconds) => {
    const random = createRandom(seconds);
    const line = new BySecond<Item>();
    const items: Item[] = [];
    const removed: Item[] = [];
    for (let i = 0; i < 20_000; i++) {
      const isAdded = items.length < 10 || random(2) === 0;
      if (isAdded) {
        const again = random(2) === 0 ? removed.pop() : undefined;
        const item: Item = again ?? { second: 0, previous: undefined, next: undefined };
        item.second = random(seconds);
        line.add(item.second, item);
        items.push(item);
      } else {
        const gone = random(3) === 0 ? line.first() : items[random(items.length)];
        if (gone === undefined) throw new Error("There are some");
        line.remove(gone.second, gone);
        items.splice(items.indexOf(gone), 1);
        removed.push(gone);
      }
      expect(line.first()).toBe(findFirst(items));
      expect(line.size).toBe(items.length);
    }
  },
);
