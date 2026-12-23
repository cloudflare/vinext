Copies of two Next.js v16.4.6 e2e suites that invert their expectation in
deploy mode because of Vercel platform limits:

- `expire-time.test.ts.txt`: `test/e2e/app-dir/expire-time/expire-time.test.ts`
- `prerender-encoding.test.ts.txt`: `test/e2e/app-dir/prerender-encoding/prerender-encoding.test.ts`

`tests/nextjs-deploy-vercel-only-failures.test.ts` copies them into a
temporary Next.js checkout and runs `scripts/patch-nextjs-vercel-only-failures.mjs`
on it. They keep a `.txt` extension so Vitest doesn't collect them and the
formatter leaves them byte-for-byte as upstream.
