// Not in the Next.js fixture: a slow `unstable_cache` call outside <Suspense>
// is part of the static shell, so the build waits for it even while a
// sibling's uncached data already waits inside <Suspense>, as Next.js holds
// its prerender's cache signal open for the call
// (server/web/spec-extension/unstable-cache.ts).
import { Suspense } from "react";
import { unstable_cache } from "next/cache";
import { connection } from "next/server";

const getSlowValue = unstable_cache(async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return "slow value";
}, ["unstable-cache-shell"]);

async function Slow() {
  return <p>{await getSlowValue()}</p>;
}

async function Uncached() {
  await connection();
  return <p>Uncached data</p>;
}

export default function Page() {
  return (
    <main>
      <Slow />
      <Suspense fallback={<p>Loading...</p>}>
        <Uncached />
      </Suspense>
    </main>
  );
}
