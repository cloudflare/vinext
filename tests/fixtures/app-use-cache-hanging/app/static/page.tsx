// Ported from Next.js test/e2e/app-dir/use-cache-hanging/app/static/page.tsx
async function getCachedData(): Promise<string> {
  "use cache";

  // A cache fill that never completes, exceeding the configured
  // `useCacheTimeout`, so the fill times out.
  await new Promise<void>(() => {});

  return "data";
}

async function Cached() {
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
