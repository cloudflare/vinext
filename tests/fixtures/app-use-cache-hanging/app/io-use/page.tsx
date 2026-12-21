// Like /io, with `use(io())`: Next.js resolves a dev request's `io()` in its
// Dynamic render stage (packages/next/src/server/request/io.ts), so the
// component only continues, and renders the cache fill, once the render is
// there.
import { io } from "next/cache";
import { type ReactNode, Suspense, use } from "react";

// The sleep is longer than the configured `experimental.useCacheTimeout`
// (2s), so the page fails if the timer is armed.
async function Cached(): Promise<ReactNode> {
  "use cache";

  await new Promise((resolve) => setTimeout(resolve, 3_000));

  return <p id="cached">cached</p>;
}

function Dynamic(): ReactNode {
  use(io());

  return <Cached />;
}

export default function Page() {
  return (
    <Suspense fallback="Loading...">
      <Dynamic />
    </Suspense>
  );
}
