// Ported from Next.js: test/e2e/app-dir/cache-components-errors/fixtures/http-access-fallback-prerender/app/not-found
// The page calls notFound(), and its client not-found boundary calls
// useSearchParams() without <Suspense>. Next.js skips static shell validation
// during fallback recovery and emits the route's static 404 artifact.
import { notFound } from "next/navigation";

export default function Page() {
  notFound();
}
