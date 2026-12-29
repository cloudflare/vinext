import { unstable_noStore } from "next/cache";
import { env } from "cloudflare:workers";

// A `dynamic = "error"` page that calls `unstable_noStore()` before it reads a
// Cloudflare binding. In Next.js, `unstable_noStore()` under
// `dynamic = "error"` throws (`markCurrentScopeAsDynamic`), so the build fails
// either way; the noStore call mustn't leave the page to runtime as dynamic.
export const dynamic = "error";

export default async function Page(): Promise<React.ReactNode> {
  unstable_noStore();
  await new Promise((resolve) => setTimeout(resolve, 10));
  return <p>{String((env as Record<string, unknown>).MY_BINDING)}</p>;
}
