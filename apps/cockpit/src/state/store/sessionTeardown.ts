const teardowns = new Set<() => void>();

/**
 * Runs `teardown` whenever the signed-in session ends or the store resets, before the store
 * publishes the new state. Module caches that hold session data register here once, at load.
 */
export function registerSessionTeardown(teardown: () => void): () => void {
  teardowns.add(teardown);
  return () => {
    teardowns.delete(teardown);
  };
}

export function runSessionTeardown(): void {
  for (const teardown of teardowns) teardown();
}
