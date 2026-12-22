import { after } from "next/server";

// The 404 page's after() work outlasts staticPageGenerationTimeout (1 s in
// tests/after-build-error.test.ts) on its first render, and every later render
// throws. Once a page times out, Next.js' export retries any later failure of
// it within 3 attempts (export/worker.ts exportPageWithRetry), and fails the
// page when its last attempt fails. The app has no pages, since every page's
// payload renders this component too.
let renders = 0;

export default function NotFound() {
  renders += 1;
  if (renders > 1) {
    throw new Error('Render failed on route "/_not-found"');
  }
  after(() => new Promise<void>((resolve) => setTimeout(resolve, 3_000)));
  return <div>Not found that is slow once, then throws</div>;
}
