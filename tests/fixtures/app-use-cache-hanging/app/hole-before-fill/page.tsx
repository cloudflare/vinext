// Not in the Next.js fixture: request data read without awaiting it, then a
// cache fill that never settles. Next.js's prerender carries on past the
// unawaited `headers()` and runs the fill with its timeout, so the fill times
// out instead of hanging the build.
import { headers } from "next/headers";

async function getCachedData(): Promise<string> {
  "use cache";

  // A cache fill that never completes, exceeding the configured
  // `useCacheTimeout`, so the fill times out.
  await new Promise<void>(() => {});

  return "data";
}

async function Cached() {
  void headers();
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
