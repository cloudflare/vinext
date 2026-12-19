import { cacheLife } from "next/cache";
import { Suspense } from "react";

// A stale time of exactly 30 seconds is still prefetchable, so the page stays
// static.
async function getValue() {
  "use cache";
  cacheLife({ stale: 30, revalidate: 100, expire: 1000 });
  return "prefetchable-stale value";
}

async function Value() {
  return <p id="value">{await getValue()}</p>;
}

export default function PrefetchableStalePage() {
  return (
    <Suspense fallback={<p id="fallback">loading</p>}>
      <Value />
    </Suspense>
  );
}
