import { revalidateTag } from "next/cache";

// Next.js's export runs this in a legacy prerender store, where revalidateTag()
// throws DynamicServerError without invalidating: nothing is written, and the
// build doesn't fail.
export const revalidate = false;

export async function GET() {
  revalidateTag("posts", "max");
  return new Response("revalidated a tag");
}
