// Adapted from Next.js: test/e2e/app-dir/cache-components/app/headers/exercise/page.tsx
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/app/headers/exercise/page.tsx
import { headers } from "next/headers";

export default async function Page() {
  const allHeaders = await headers();
  // Throws without the header: the prerender must never get here.
  return <p id="sentinel">{allHeaders.get("x-sentinel")!.toUpperCase()}</p>;
}
