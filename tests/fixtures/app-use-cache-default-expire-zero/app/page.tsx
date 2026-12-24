import { Suspense } from "react";

// A single, non-nested 'use cache' with no inline cacheLife(). It inherits the
// app's `default` profile (`expire: 0`), so it is a dynamic hole, not a
// nested-cache misconfiguration.
async function CachedValue() {
  "use cache";
  return <p id="value">{new Date().toISOString()}</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p id="fallback">Loading...</p>}>
      <CachedValue />
    </Suspense>
  );
}
