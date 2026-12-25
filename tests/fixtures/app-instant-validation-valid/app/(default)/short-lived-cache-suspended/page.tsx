// Not in the Next.js fixture: a short-lived "use cache" entry inside
// <Suspense> leaves the static shell intact.
import { Suspense } from "react";
import { cacheLife } from "next/cache";

async function getShortLivedValue() {
  "use cache";
  cacheLife("seconds");
  return "short-lived value";
}

async function ShortLived() {
  return <p>{await getShortLivedValue()}</p>;
}

export default function Page() {
  return (
    <main>
      <Suspense fallback={<p>Loading...</p>}>
        <ShortLived />
      </Suspense>
    </main>
  );
}
