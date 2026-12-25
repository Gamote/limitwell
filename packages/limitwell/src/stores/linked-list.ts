/** What an item knows of those that stand right before and behind it in its list. */
export interface InList<Item> {
  previous: Item | undefined;
  next: Item | undefined;
}

/**
 * Items in the order in which they were added. The links are in the items. V8 would carry a `Set` that every request
 * passes into old memory, and with it whole requests that are long over.
 */
export class LinkedList<Item extends InList<Item>> {
  #first: Item | undefined;
  #last: Item | undefined;

  get first(): Item | undefined {
    return this.#first;
  }

  /** Adds an item that stands nowhere. */
  add(item: Item): void {
    const last = this.#last;
    item.previous = last;
    if (last === undefined) this.#first = item;
    else last.next = item;
    this.#last = item;
  }

  /** Removes an item that stands here. Without its links it keeps nobody else in memory. */
  remove(item: Item): void {
    const { previous, next } = item;
    if (previous === undefined) this.#first = next;
    else previous.next = next;
    if (next === undefined) this.#last = previous;
    else next.previous = previous;
    item.previous = undefined;
    item.next = undefined;
  }

  /** A copy, since an item may go as soon as it is told something. */
  all(): readonly Item[] {
    const items: Item[] = [];
    for (let item = this.#first; item !== undefined; item = item.next) items.push(item);
    return items;
  }
}
