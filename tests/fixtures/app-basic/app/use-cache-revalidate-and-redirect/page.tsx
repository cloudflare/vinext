// Ported from Next.js test/e2e/app-dir/use-cache/app/(dynamic)/revalidate-and-redirect/page.tsx.
// Used by E2E: app-router-prod/use-cache-revalidate-and-redirect.spec.ts
import Link from "next/link";
import { cacheTag } from "next/cache";
import { connection } from "next/server";
import { TAG, withLaggingStore } from "./lagging-store";

async function getCachedValue() {
  "use cache: remote";
  cacheTag(TAG);
  return crypto.randomUUID();
}

export default async function Page() {
  // Make the page dynamic, as we don't want to deal with ISR in this scenario.
  await connection();

  const [a, b] = await withLaggingStore(async () => [
    await getCachedValue(),
    await getCachedValue(),
  ]);

  return (
    <div>
      <p id="a">{a}</p>
      <p id="b">{b}</p>
      <Link href="/use-cache-revalidate-and-redirect/redirect">
        Go to /use-cache-revalidate-and-redirect/redirect
      </Link>
    </div>
  );
}
