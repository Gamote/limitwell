import { type InList, LinkedList } from "../linked-list.js";

/** Items in the order of a time, to the second. */
export class BySecond<Item extends InList<Item>> {
  /** In the same second they know each other, which takes less memory than an array for each. */
  readonly #items = new Map<number, LinkedList<Item>>();
  /** A binary heap with the earliest second at 0. A second that lost its items stays until it gets there. */
  #heap: number[] = [];
  #size = 0;

  get size(): number {
    return this.#size;
  }

  /** No item has an earlier time, and there may be none with this one. */
  get earliest(): number {
    return this.#heap[0] ?? Number.POSITIVE_INFINITY;
  }

  /** Adds an item that stands nowhere. */
  add(second: number, item: Item): void {
    this.#size++;
    const known = this.#items.get(second);
    const items = known ?? new LinkedList<Item>();
    items.add(item);
    if (known !== undefined) return;
    this.#items.set(second, items);
    this.#push(second);
  }

  /** Removes an item that stands here in this second. */
  remove(second: number, item: Item): void {
    const items = this.#items.get(second);
    if (items === undefined) return;
    items.remove(item);
    this.#size--;
    if (items.first === undefined) this.#items.delete(second);
  }

  /** The item with the earliest time. */
  first(): Item | undefined {
    while (this.#heap.length > 0) {
      const item = this.#items.get(this.#heap[0] ?? 0)?.first;
      if (item !== undefined) return item;
      this.#pop();
    }
    return undefined;
  }

  #push(second: number): void {
    // More seconds without items than with some: starting over costs less than carrying them along.
    if (this.#heap.length > 2 * this.#items.size + 64) {
      // A sorted list is a heap.
      this.#heap = [...this.#items.keys()].sort((a, b) => a - b);
      return;
    }
    const heap = this.#heap;
    let at = heap.push(second) - 1;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      const above = heap[parent] ?? 0;
      if (above <= second) break;
      heap[at] = above;
      at = parent;
    }
    heap[at] = second;
  }

  #pop(): void {
    const heap = this.#heap;
    const last = heap.pop();
    if (last === undefined || heap.length === 0) return;
    let at = 0;
    for (;;) {
      const left = 2 * at + 1;
      const right = left + 1;
      const child = (heap[right] ?? Infinity) < (heap[left] ?? Infinity) ? right : left;
      const below = heap[child];
      if (below === undefined || below >= last) break;
      heap[at] = below;
      at = child;
    }
    heap[at] = last;
  }
}
