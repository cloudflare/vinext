// Ported from Next.js test/e2e/app-dir/use-cache-hanging/app/dynamic/page.tsx
import { connection } from "next/server";
import { type ReactNode, Suspense } from "react";

// A cache fill after `connection()` is not subject to the dev fill timeout,
// like prerendering, which never runs it. The sleep is longer than the
// configured `experimental.useCacheTimeout` (2s), so the page fails if the
// timer is armed.
async function Cached(): Promise<ReactNode> {
  "use cache";

  await new Promise((resolve) => setTimeout(resolve, 3_000));

  return <p id="cached">cached</p>;
}

async function Dynamic(): Promise<ReactNode> {
  await connection();

  return <Cached />;
}

export default function Page() {
  return (
    <Suspense fallback="Loading...">
      <Dynamic />
    </Suspense>
  );
}
