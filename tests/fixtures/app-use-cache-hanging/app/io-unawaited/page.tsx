// Unlike /io, `io()` isn't awaited: Next.js's `io()` only resolves once the
// render reaches its Dynamic stage (packages/next/src/server/request/io.ts),
// so a fill that starts before then is still subject to the dev fill timeout.
import { io } from "next/cache";

async function getCachedData(): Promise<string> {
  "use cache";

  // A cache fill that never completes, exceeding the configured
  // `useCacheTimeout`, so the fill times out.
  await new Promise<void>(() => {});

  return "data";
}

async function Cached() {
  void io();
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
