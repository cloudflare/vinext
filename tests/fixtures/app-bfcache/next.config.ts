import type { NextConfig } from "vinext";

const nextConfig: NextConfig = {
  cacheComponents: true,
  // Next.js enables Strict Mode in App Router dev by default, which doubles
  // effects on mount. Opt out so the specs compare single effect counts, and
  // so app-router-bfcache/react-strict-mode-disabled.spec.ts covers `false`.
  reactStrictMode: false,
  async rewrites() {
    return [
      {
        source: "/nextjs-compat/segment-cache-metadata/rewrite-to-page-with-dynamic-head",
        destination: "/nextjs-compat/segment-cache-metadata/page-with-dynamic-head",
      },
      {
        source:
          "/nextjs-compat/segment-cache-metadata/rewrite-to-page-with-runtime-prefetchable-head",
        destination: "/nextjs-compat/segment-cache-metadata/page-with-runtime-prefetchable-head",
      },
    ];
  },
};

export default nextConfig;
