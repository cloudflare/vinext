// Mirrors Next.js test/e2e/app-dir/use-cache-hanging/next.config.js, with a
// shorter `useCacheTimeout` (seconds) so the test stays fast.
export default {
  cacheComponents: true,
  experimental: {
    useCacheTimeout: 2,
  },
};
