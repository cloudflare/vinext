// Ported from Next.js: test/e2e/app-dir/use-cache-default-profile-expire-zero/next.config.js
export default {
  cacheComponents: true,
  cacheLife: {
    // Every 'use cache' without an inline cacheLife() is dynamic by default.
    // `revalidate` and `stale` are backfilled from the built-in default.
    default: { expire: 0 },
  },
};
