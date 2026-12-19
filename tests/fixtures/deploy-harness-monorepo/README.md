A Next.js monorepo layout like the deploy suite's `non-root-project-monorepo`:
the project lives in `apps/web`, below a workspace root without an app or pages
directory. `tests/e2e-deploy-script.test.ts` checks that the deploy harness
builds `apps/web`.
