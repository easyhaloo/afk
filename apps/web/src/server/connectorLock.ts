const CONNECTOR_AUTH_QUEUES_KEY = Symbol.for('afk.connector-auth.queues');

function getQueues(): Map<string, Promise<unknown>> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[CONNECTOR_AUTH_QUEUES_KEY] as Map<string, Promise<unknown>> | undefined;
  if (!map) {
    map = new Map<string, Promise<unknown>>();
    g[CONNECTOR_AUTH_QUEUES_KEY] = map;
  }
  return map;
}

/**
 * Run a connector authentication operation inside a server-side, per-key
 * in-memory serial queue. Zero disk lock files are created, different keys
 * execute in parallel without blocking each other, and entries are cleaned up
 * automatically when settled.
 */
export function runExclusiveConnectorAuth<T>(lockKey: string, operation: () => Promise<T>): Promise<T> {
  const key = lockKey.trim() || 'default';
  const queues = getQueues();
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  const settled = next.catch(() => undefined);
  queues.set(key, settled);
  void settled.finally(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return next;
}
