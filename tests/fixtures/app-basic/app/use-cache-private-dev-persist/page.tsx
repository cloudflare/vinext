import { Suspense } from "react";
import { cacheTag } from "next/cache";

// Ported from Next.js: test/e2e/app-dir/use-cache-private/app/stale-while-revalidate/page.tsx
async function getPrivateValue() {
  "use cache: private";
  cacheTag("use-cache-private-dev-persist");
  return `${new Date().toISOString()}-${Math.random()}`;
}

async function PrivateValue() {
  return <p id="value">{await getPrivateValue()}</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <PrivateValue />
    </Suspense>
  );
}
