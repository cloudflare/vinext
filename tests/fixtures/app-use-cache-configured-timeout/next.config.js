// Mirrors Next.js test/e2e/app-dir/use-cache-configured-timeout/next.config.js,
// scaled down so the test stays fast:
//   - `staticPageGenerationTimeout: 2` → the prerender clamp is 1.8s.
//   - `useCacheTimeout: 4` applies unclamped in dev.
//   - `/below-dev-timeout` sleeps 3s: it fills in dev and times out in a build.
//   - `/above-dev-timeout` sleeps 6s: it times out in dev and in a build.
export default {
  cacheComponents: true,
  staticPageGenerationTimeout: 2,
  experimental: {
    useCacheTimeout: 4,
  },
};
