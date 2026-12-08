// A module-scoped dedupe layer, the pattern Next.js's deadlock probe names.
const inflight = new Map<string, Promise<unknown>>();

export function dedupe<T>(key: string, load: () => Promise<T>): Promise<T> {
  let pending = inflight.get(key) as Promise<T> | undefined;
  if (!pending) {
    pending = load();
    inflight.set(key, pending);
  }
  return pending;
}
