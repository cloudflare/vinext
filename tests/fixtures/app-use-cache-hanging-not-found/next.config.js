// Like test/e2e/app-dir/use-cache-hanging/next.config.js, with a short
// `useCacheTimeout` (seconds) so the test stays fast.
export default {
  cacheComponents: true,
  experimental: {
    useCacheTimeout: 2,
  },
};
