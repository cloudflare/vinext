import type { NextConfig } from "vinext";

const optimisticRewriteRoot = "/nextjs-compat/optimistic-routing-rewrite";

const nextConfig: NextConfig = {
  cacheComponents: true,
  // Next.js enables Strict Mode in App Router dev by default, which doubles
  // effects on mount. vinext doesn't apply it to the App Router yet
  // (cloudflare/vinext#2676), so opt out to compare the same effect counts.
  reactStrictMode: false,
  async redirects() {
    return [
      {
        // test/e2e/app-dir/segment-cache/optimistic-routing-redirect-prefetch-loop-regression:
        // a URL under the dynamic [collection]/[...slug] route permanently
        // redirects to a static route whose tree has a different shape.
        source: "/nextjs-compat/optimistic-routing-redirect/docs/changelog",
        destination: "/nextjs-compat/optimistic-routing-redirect/changelog",
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return {
      // test/e2e/app-dir/segment-cache/optimistic-routing-rewrite-detection-regression:
      // each rewrite renders a route the URL would not route to by itself.
      // They run before the filesystem, so featured goes through [teamSlug]
      // even though a static featured page exists.
      beforeFiles: [
        {
          source: `${optimisticRewriteRoot}/featured`,
          destination: `${optimisticRewriteRoot}/some-team`,
        },
        {
          source: `${optimisticRewriteRoot}/team-shorter`,
          destination: `${optimisticRewriteRoot}/team-shorter/overview`,
        },
        {
          source: `${optimisticRewriteRoot}/:teamSlug/garbage`,
          destination: `${optimisticRewriteRoot}/:teamSlug`,
        },
      ],
      afterFiles: [
        {
          source: "/nextjs-compat/segment-cache-metadata/rewrite-to-page-with-dynamic-head",
          destination: "/nextjs-compat/segment-cache-metadata/page-with-dynamic-head",
        },
        {
          source:
            "/nextjs-compat/segment-cache-metadata/rewrite-to-page-with-runtime-prefetchable-head",
          destination: "/nextjs-compat/segment-cache-metadata/page-with-runtime-prefetchable-head",
        },
      ],
      fallback: [],
    };
  },
};

export default nextConfig;
