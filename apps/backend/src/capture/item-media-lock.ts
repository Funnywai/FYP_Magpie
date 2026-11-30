/**
 * Process-local per-item serialization for capture media publication,
 * compensation, and deletion. The lock is keyed by item id, so unrelated items
 * never wait on each other. It is not reentrant, so callers must not nest calls
 * for the same item. It is not a distributed lease: the backend still runs as a
 * single instance (SPEC §9).
 */

const tails = new Map<string, Promise<void>>();

export async function withItemMediaLock<T>(itemId: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(itemId) ?? Promise.resolve();

  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });

  // The stored tail must never reject, otherwise one failed job would poison
  // every later waiter for the same item.
  const tail = previous.then(() => current);
  tails.set(itemId, tail);

  await previous;

  try {
    return await fn();
  } finally {
    release();
    if (tails.get(itemId) === tail) tails.delete(itemId);
  }
}
