// Regression fixture ported from the Next.js deploy-suite test:
// .nextjs-ref/test/e2e/app-dir/pages-prefetch-as-app-route/pages/modal.js
//
// A Pages route that is the static prefix of the App route
// app/prefetch-flagged-prefix/[id], served at /prefetch-flagged-prefix and,
// through a config rewrite, at /prefetch-flagged-pretty.
// Used by E2E: app-router-prod/pages-prefetch-as-app-route.spec.ts
export function getServerSideProps() {
  return { props: { title: "hello from pages/prefetch-flagged-prefix" } };
}

export default function PrefetchFlaggedPrefixPage({ title }: { title: string }) {
  return <p id="flagged-page">{title}</p>;
}
