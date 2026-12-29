// Adapted from Next.js: test/e2e/app-dir/cache-components/app/cookies/exercise/page.tsx
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/app/cookies/exercise/page.tsx
import { cookies } from "next/headers";

export default async function Page() {
  const allCookies = await cookies();
  // Throws without the cookie: the prerender must never get here.
  return <p id="sentinel">{allCookies.get("x-sentinel")!.value}</p>;
}
