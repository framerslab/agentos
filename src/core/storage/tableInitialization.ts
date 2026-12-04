const tails = new WeakMap<object, Promise<void>>();

/** Order table discovery and creation on a shared adapter. A failed open releases its place. */
export function initializeStorageTables<T>(adapter: object, work: () => Promise<T>): Promise<T> {
  const open = (tails.get(adapter) ?? Promise.resolve()).then(work);
  const tail = open.then(() => undefined, () => undefined);
  tails.set(adapter, tail);
  void tail.then(() => {
    if (tails.get(adapter) === tail) tails.delete(adapter);
  });
  return open;
}
