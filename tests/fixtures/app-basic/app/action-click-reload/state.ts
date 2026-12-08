// Server-side record of the fire-and-forget actions that reached the server.
const calls = new Map<string, number>();

export function recordCall(key: string): void {
  calls.set(key, (calls.get(key) ?? 0) + 1);
}

export function readCalls(key: string): number {
  return calls.get(key) ?? 0;
}
