import Link from "next/link";

// The entry page of Next.js's test/e2e/app-dir/fallback-prefetch fixture: a
// link to a `force-static` dynamic route whose generateStaticParams returns no
// paths, so its prefetch targets a page the build never generated.
export default function FallbackPrefetchIndex() {
  return (
    <Link href="/fallback-prefetch/random-id" data-testid="fallback-prefetch-link">
      Fallback Prefetch
    </Link>
  );
}
