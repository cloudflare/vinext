// The page calls notFound(), and the not-found boundary that replaces it reads
// cookies() outside <Suspense>: Next.js renders that boundary in the same
// prerender, so the route has no static shell.
import { notFound } from "next/navigation";

export default function Page() {
  notFound();
}
