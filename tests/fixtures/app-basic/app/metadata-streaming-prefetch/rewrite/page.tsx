import Link from "next/link";

// No App route matches the link's href: middleware rewrites it onto
// /metadata-streaming-prefetch/slow.
export default function MetadataStreamingPrefetchRewrite() {
  return (
    <main>
      <Link href="/metadata-streaming-rewritten-slow" id="to-rewritten-slow">
        to rewritten slow
      </Link>
      <p>rewrite page</p>
    </main>
  );
}
