// Not in the Next.js fixture: a slow "use cache" fill outside <Suspense> is
// part of the static shell, so the build waits for it even while a sibling's
// uncached data already waits inside <Suspense>.
import { Suspense } from "react";
import { connection } from "next/server";

async function getCachedValue() {
  "use cache";
  await new Promise((resolve) => setTimeout(resolve, 300));
  return "cached value";
}

async function Cached() {
  return <p>{await getCachedValue()}</p>;
}

async function Uncached() {
  await connection();
  return <p>Uncached data</p>;
}

export default function Page() {
  return (
    <main>
      <Cached />
      <Suspense fallback={<p>Loading...</p>}>
        <Uncached />
      </Suspense>
    </main>
  );
}
