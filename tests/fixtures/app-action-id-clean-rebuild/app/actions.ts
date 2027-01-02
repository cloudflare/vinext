"use server";

// Counts runs in this process, so a test can tell whether a production server
// started in-process ran the action.
export async function save() {
  const store = globalThis as { __vinextActionIdCleanRebuildRuns?: number };
  store.__vinextActionIdCleanRebuildRuns = (store.__vinextActionIdCleanRebuildRuns ?? 0) + 1;
  return "saved";
}
