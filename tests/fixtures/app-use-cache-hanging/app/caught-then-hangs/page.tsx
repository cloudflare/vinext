// The cached function catches an earlier invalid dynamic usage (`cookies()`
// inside "use cache"), then hangs. Next.js records the timeout as the
// request's invalid dynamic usage error (`workStore.invalidDynamicUsageError =
// error` in use-cache-wrapper.ts), replacing the earlier one, since it is
// what failed the fill.
import { cookies } from "next/headers";

async function getCachedData(): Promise<string> {
  "use cache";

  try {
    await cookies();
  } catch {
    // Ignored, as the page under test does.
  }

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
