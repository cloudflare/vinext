// Mirrors Next.js test/e2e/app-dir/use-cache-configured-timeout/next.config.js,
// scaled down so the test stays fast:
//   - `staticPageGenerationTimeout: 2` → the prerender clamp is 1.8s.
//   - `useCacheTimeout: 4` applies unclamped in Next.js dev (vinext doesn't
//     time out dev fills yet).
//   - `/below-dev-timeout` sleeps 3s and `/above-dev-timeout` 6s: both time
//     out in a build.
export default {
  cacheComponents: true,
  staticPageGenerationTimeout: 2,
  experimental: {
    useCacheTimeout: 4,
  },
};
