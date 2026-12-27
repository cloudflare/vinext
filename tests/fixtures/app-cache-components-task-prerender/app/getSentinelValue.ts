// Ported from Next.js: test/e2e/app-dir/cache-components/app/getSentinelValue.tsx
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/app/getSentinelValue.tsx
export function getSentinelValue() {
  return process.env.NEXT_PHASE === "phase-production-build" ? "at buildtime" : "at runtime";
}
