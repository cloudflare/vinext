// Ported from Next.js: test/e2e/app-dir/app-prefetch/prefetching.stale-times.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-prefetch/prefetching.stale-times.test.ts
export default {
  experimental: {
    staleTimes: {
      static: 30,
      dynamic: 5,
    },
  },
};
