import { after } from "next/server";

// after() work that outlasts staticPageGenerationTimeout (1 s in
// tests/after-build-error.test.ts) on the first render. Each later render
// throws after its shell flushed (behind loading.tsx), which the build records
// as a failure that isn't fatal on its own. Once a page times out, Next.js'
// export fails it when its last attempt fails (export/worker.ts
// exportPageWithRetry), so the build still fails.
//
// The explicit config makes the build render it as a static page, not
// speculatively (a speculative render that fails is skipped).
export const revalidate = 60;

let renders = 0;

async function Unavailable(): Promise<never> {
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  throw new Error("/page-slow-then-unavailable is unavailable");
}

export default function Index() {
  renders += 1;
  if (renders === 1) {
    after(() => new Promise<void>((resolve) => setTimeout(resolve, 3_000)));
    return <div>Static page with after() that is slow, then unavailable</div>;
  }
  return <Unavailable />;
}
