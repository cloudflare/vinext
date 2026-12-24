// Ported from Next.js test/e2e/app-dir/use-cache-hanging/app/runtime/page.tsx
import { cookies } from "next/headers";
import { Suspense } from "react";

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

async function Runtime() {
  await cookies();

  return <Cached />;
}

export default function Page() {
  return (
    <Suspense fallback="Loading...">
      <Runtime />
    </Suspense>
  );
}
