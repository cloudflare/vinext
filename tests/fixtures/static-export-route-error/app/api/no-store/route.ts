import { unstable_noStore } from "next/cache";

// Under Next.js's `dynamic = "error"` for exported handlers, unstable_noStore()
// throws StaticGenBailoutError, so this fails the export.
export const revalidate = false;

export async function GET() {
  unstable_noStore();
  return new Response("no-store route handler");
}
