// Ported from Next.js:
// test/e2e/app-dir/segment-cache/optimistic-routing-redirect-prefetch-loop-regression/app/changelog/page.tsx
export default function ChangelogPage() {
  return (
    <>
      <h1 id="changelog-page">Changelog</h1>
      <p>A static route. docs/changelog redirects here with a 308.</p>
    </>
  );
}
