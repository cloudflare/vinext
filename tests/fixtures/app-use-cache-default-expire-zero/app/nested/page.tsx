import { Suspense } from "react";
import { cacheLife } from "next/cache";

async function innerCache() {
  "use cache";
  cacheLife({ expire: 60 }); // short, under the prerenderable minimum
  return new Date().toISOString();
}

async function outerCache() {
  "use cache";
  // No explicit cacheLife(). The app's default profile is itself dynamic, so
  // the short-lived inner cache must not raise the nested-cache error.
  return innerCache();
}

async function NestedValue() {
  const value = await outerCache();
  return <p id="value">{value}</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p id="fallback">Loading...</p>}>
      <NestedValue />
    </Suspense>
  );
}
