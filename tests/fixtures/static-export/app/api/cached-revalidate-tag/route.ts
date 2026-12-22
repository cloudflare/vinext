import { revalidateTag, unstable_cache } from "next/cache";

// Inside a cached function, Next.js's revalidateTag() throws its
// cached-function error before the export's legacy prerender store sees it, so
// it doesn't make the route dynamic: a handler that catches it is written.
export const revalidate = false;

const revalidateInCache = unstable_cache(async () => {
  revalidateTag("posts", "max");
  return "revalidated";
}, ["cached-revalidate-tag"]);

export async function GET() {
  try {
    await revalidateInCache();
  } catch {
    // Dropped, as a handler may.
  }
  return new Response("revalidated a tag in a cached function");
}
