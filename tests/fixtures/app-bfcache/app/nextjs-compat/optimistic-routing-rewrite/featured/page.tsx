// Ported from Next.js:
// test/e2e/app-dir/segment-cache/optimistic-routing-rewrite-detection-regression/app/featured/page.tsx
// A beforeFiles rewrite sends every request for this URL through [teamSlug],
// so this page is never served. It exists to make featured a static sibling
// of [teamSlug]: a request for it could not reach [teamSlug] without the
// rewrite.
export default function FeaturedPage() {
  return (
    <main>
      <h1 id="featured-page">FEATURED</h1>
    </main>
  );
}
