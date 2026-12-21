// Like /dynamic, after `io()`: Next.js resolves a dev request's `io()` in
// its Dynamic render stage (packages/next/src/server/request/io.ts), so a
// cache fill after it is not subject to the dev fill timeout.
import { io } from "next/cache";
import { type ReactNode, Suspense } from "react";

// The sleep is longer than the configured `experimental.useCacheTimeout`
// (2s), so the page fails if the timer is armed.
async function Cached(): Promise<ReactNode> {
  "use cache";

  await new Promise((resolve) => setTimeout(resolve, 3_000));

  return <p id="cached">cached</p>;
}

async function Dynamic(): Promise<ReactNode> {
  await io();

  return <Cached />;
}

export default function Page() {
  return (
    <Suspense fallback="Loading...">
      <Dynamic />
    </Suspense>
  );
}
