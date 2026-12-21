import { Suspense } from "react";
import { cacheLife } from "next/cache";

// Not part of the Next.js fixture. A single 'use cache' with `revalidate: 0`
// and an `expire` above the 5-minute minimum, so only the zero `revalidate`
// makes it a dynamic hole.
async function CachedValue() {
  "use cache";
  cacheLife({ revalidate: 0, expire: 3600 });
  return <p id="value">{new Date().toISOString()}</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p id="fallback">Loading...</p>}>
      <CachedValue />
    </Suspense>
  );
}
