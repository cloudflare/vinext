// Like /static, but the page starts the hanging fill without waiting on it.
// Next.js waits for every cache read the prerender started
// (`cacheSignal.cacheReady()` in app-render.tsx) before it accepts the page,
// so the fill still times out and fails the build.
async function getCachedData(): Promise<string> {
  "use cache";

  // A cache fill that never completes, exceeding the configured
  // `useCacheTimeout`, so the fill times out.
  await new Promise<void>(() => {});

  return "data";
}

export default function Page() {
  void getCachedData().catch(() => {});

  return <p id="result">rendered</p>;
}
