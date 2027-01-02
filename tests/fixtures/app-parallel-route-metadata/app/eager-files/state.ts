const stateKey = Symbol.for("vinext.test.eager-files");
const globalWithState = globalThis as typeof globalThis & {
  [stateKey]?: { started: boolean; waiters: (() => void)[] };
};

function getState() {
  return (globalWithState[stateKey] ??= { started: false, waiters: [] });
}

export function markImageMetadataStarted() {
  const state = getState();
  state.started = true;
  for (const resolve of state.waiters.splice(0)) resolve();
}

export function waitForImageMetadata(): Promise<void> {
  const state = getState();
  if (state.started) return Promise.resolve();
  return new Promise((resolve) => state.waiters.push(resolve));
}
