// The page calls notFound(), and the not-found boundary that replaces it reads
// cookies() outside <Suspense>. Like Next.js's prerender, which recovers from
// the HTTP access fallback with its `__next_error__` shell
// (test/e2e/app-dir/cache-components-errors/http-access-fallback-prerender.util.ts),
// the build doesn't fail the route.
import { notFound } from "next/navigation";

export default function Page() {
  notFound();
}
