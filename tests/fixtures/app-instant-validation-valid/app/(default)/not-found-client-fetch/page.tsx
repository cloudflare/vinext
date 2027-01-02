// The page calls notFound(), and its client not-found boundary makes a
// no-store fetch outside <Suspense>. Next.js's fallback recovery doesn't hold
// the boundary's HTML render to a static shell, so the route builds. Here the
// fetch runs, and the route is skipped as dynamic, as before static shell
// validation.
import { notFound } from "next/navigation";

export default function Page() {
  notFound();
}
