// Like /dynamic, after a `cache: "no-store"` fetch: in a dev render, Next.js
// waits for the Dynamic stage before it makes such a fetch
// (packages/next/src/server/lib/patch-fetch.ts), so a cache fill after it is
// not subject to the dev fill timeout.
import { type ReactNode, Suspense } from "react";

// The sleep is longer than the configured `experimental.useCacheTimeout`
// (2s), so the page fails if the timer is armed.
async function Cached(): Promise<ReactNode> {
  "use cache";

  await new Promise((resolve) => setTimeout(resolve, 3_000));

  return <p id="cached">cached</p>;
}

async function Dynamic(): Promise<ReactNode> {
  await (await fetch("data:text/plain,no-store-value", { cache: "no-store" })).text();

  return <Cached />;
}

export default function Page() {
  return (
    <Suspense fallback="Loading...">
      <Dynamic />
    </Suspense>
  );
}
