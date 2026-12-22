// The page calls notFound(), and its client not-found boundary reads request
// data outside <Suspense>. Next.js's fallback recovery doesn't hold the
// boundary's HTML render to a static shell, so the route builds (Next.js:
// test/e2e/app-dir/cache-components-errors/http-access-fallback-prerender.util.ts,
// "should skip static shell validation during fallback recovery").
import { notFound } from "next/navigation";

export default function Page() {
  notFound();
}
