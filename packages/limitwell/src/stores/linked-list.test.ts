import { expect, it } from "vitest";
import { type InList, LinkedList } from "./linked-list.ts";
import { createRandom } from "./suite/random.ts";

interface Item extends InList<Item> {
  readonly id: number;
}

it("a list has the items that a plain one would have, in the same order, and lets go of the others", () => {
  const random = createRandom(7);
  const items = Array.from(
    { length: 12 },
    (_, id): Item => ({ id, previous: undefined, next: undefined }),
  );
  const list = new LinkedList<Item>();
  let plain: readonly Item[] = [];
  for (let step = 0; step < 5000; step++) {
    const item = items[random(items.length)] as Item;
    const isThere = plain.includes(item);
    if (isThere) list.remove(item);
    else list.add(item);
    plain = isThere ? plain.filter((other) => other !== item) : [...plain, item];
    expect(list.all().map(({ id }) => id)).toEqual(plain.map(({ id }) => id));
    expect(list.first?.id).toBe(plain[0]?.id);
    const others = items.filter((other) => !plain.includes(other));
    expect(others.filter(({ previous, next }) => previous ?? next)).toEqual([]);
  }
});
