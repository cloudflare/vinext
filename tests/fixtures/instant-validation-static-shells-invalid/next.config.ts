// Ported from Next.js: test/e2e/app-dir/instant-validation-static-shells/fixtures/invalid-blocking-page-below-static
// https://github.com/vercel/next.js/tree/v16.4.6/test/e2e/app-dir/instant-validation-static-shells
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
};

export default nextConfig;
