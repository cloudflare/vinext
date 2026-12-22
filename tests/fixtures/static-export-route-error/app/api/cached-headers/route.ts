import { headers } from "next/headers";
import { unstable_cache } from "next/cache";

// Inside unstable_cache, Next.js's headers() throws its cache-scope error where
// it is called, so the export fails even though the promise is never awaited.
export const revalidate = false;

const readHeaders = unstable_cache(async () => {
  void headers();
  return "cached";
}, ["cached-headers"]);

export async function GET() {
  return new Response(await readHeaders());
}
