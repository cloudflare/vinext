import { after } from "next/server";

// after() work that outlasts staticPageGenerationTimeout (1 s in
// tests/after-build-error.test.ts) on the first render, throws on the second,
// and succeeds after that. Once a page times out, Next.js' export retries any
// later failure of it too, up to 3 attempts in all (export/worker.ts
// exportPageWithRetry), so the third attempt prerenders it.
let renders = 0;

export default function Index() {
  renders += 1;
  const render = renders;
  after(async () => {
    if (render === 1) await new Promise<void>((resolve) => setTimeout(resolve, 3_000));
    if (render === 2) {
      throw new Error('after() failed on route "/page-slow-then-throws-in-after"');
    }
  });
  return <div>Static page with after() that is slow, then throws, then succeeds</div>;
}
