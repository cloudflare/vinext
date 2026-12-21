// A fetch with no cache config only resolves once a Next.js dev render
// reaches its Dynamic stage (packages/next/src/server/lib/patch-fetch.ts).
// Chaining a handler that the page never waits on doesn't get it there, so a
// fill that starts right after is still subject to the dev fill timeout.
async function getCachedData(): Promise<string> {
  "use cache";

  // A cache fill that never completes, exceeding the configured
  // `useCacheTimeout`, so the fill times out.
  await new Promise<void>(() => {});

  return "data";
}

async function Cached() {
  void fetch("data:text/plain,unawaited-value").then((response) => response.text());
  try {
    const data = await getCachedData();

    return <p id="result">{data}</p>;
  } catch (error) {
    return <p id="result">Error: {(error as Error).message}</p>;
  }
}

export default function Page() {
  return <Cached />;
}
