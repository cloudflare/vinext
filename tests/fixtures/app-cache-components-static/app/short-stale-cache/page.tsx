import { cacheLife } from "next/cache";
import { Suspense } from "react";

// Like Next.js's `cache-life-non-prefetchable` fixture: a long expire and
// revalidate, but a stale time below 30 seconds. Next.js excludes such an entry
// from every prerender (static and runtime), leaving a dynamic hole.
async function getValue() {
  "use cache";
  cacheLife({ stale: 18, revalidate: 100, expire: 1000 });
  return "short-stale value";
}

async function Value() {
  return <p id="value">{await getValue()}</p>;
}

export default function ShortStalePage() {
  return (
    <Suspense fallback={<p id="fallback">loading</p>}>
      <Value />
    </Suspense>
  );
}
