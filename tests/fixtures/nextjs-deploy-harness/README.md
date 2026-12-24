Fixtures for `tests/nextjs-deploy-harness.test.ts`.

- `next-16.2.6/` and `next-16.4.6/`: the two files `scripts/nextjs-deploy-manifest.mjs` reads from a Next.js checkout (`packages/next/package.json` and `test/deploy-tests-manifest.json`), trimmed to what the test needs.
- `not-found-non-document.test.ts.txt`: Next.js canary's `test/e2e/app-dir/not-found-non-document/not-found-non-document.test.ts` (identical in v16.4.6), with a `.txt` extension so Vitest doesn't collect it. The test copies it into a temporary checkout at its real path before running `scripts/patch-nextjs-vercel-cdn-expectations.mjs`.
