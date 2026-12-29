import { Suspense } from "react";
import { env } from "cloudflare:workers";

// A `dynamic = "error"` page that reads a Cloudflare binding, which the build
// prerender can't grant, inside Suspense after its shell. The read isn't a
// Next.js dynamic API, and `dynamic = "error"` makes every request read fail
// rather than leave the page to runtime, so, as in `next build`, the error it
// throws fails the build.
export const dynamic = "error";

async function BindingReader(): Promise<React.ReactNode> {
  await new Promise((resolve) => setTimeout(resolve, 10));
  return <p>{String((env as Record<string, unknown>).MY_BINDING)}</p>;
}

export default function Page(): React.ReactNode {
  return (
    <Suspense fallback={<p>loading</p>}>
      <BindingReader />
    </Suspense>
  );
}
