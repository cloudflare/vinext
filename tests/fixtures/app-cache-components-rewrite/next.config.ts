import type { NextConfig } from "vinext";

// Ported from Next.js: test/e2e/app-dir/revalidate-path-with-rewrites/next.config.js
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/revalidate-path-with-rewrites/next.config.js
//
// Only the Cache Components half of that fixture: app-basic carries the
// legacy half, but its segment configs are rejected under `cacheComponents`.
// The rewrites still read `__NEXT_CACHE_COMPONENTS` at config-load time, so a
// define that disagrees with the bundled route handler sends the request to a
// `/legacy` page this fixture doesn't have.
const nextConfig: NextConfig = {
  cacheComponents: true,
  async rewrites() {
    return [
      {
        source: "/static",
        destination:
          process.env.__NEXT_CACHE_COMPONENTS === "true"
            ? "/cache-components/static"
            : "/legacy/static",
      },
      {
        source: "/dynamic",
        destination:
          process.env.__NEXT_CACHE_COMPONENTS === "true"
            ? "/cache-components/dynamic"
            : "/legacy/dynamic",
      },
    ];
  },
};

export default nextConfig;
