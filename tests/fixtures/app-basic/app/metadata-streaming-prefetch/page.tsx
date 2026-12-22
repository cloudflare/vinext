import Link from "next/link";

// Ported from Next.js: test/e2e/app-dir/metadata-streaming/app/page.tsx (+ layout links)
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming/app/page.tsx
export const dynamic = "force-dynamic";

export async function generateMetadata() {
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  return { title: "metadata streaming prefetch index" };
}

export default function MetadataStreamingPrefetchIndex() {
  return (
    <main>
      <Link href="/metadata-streaming-prefetch/slow" id="to-slow">
        to slow
      </Link>
      <p>index page</p>
    </main>
  );
}
