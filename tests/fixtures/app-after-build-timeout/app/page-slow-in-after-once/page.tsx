import { after } from "next/server";

// after() work that outlasts staticPageGenerationTimeout (1 s in
// tests/after-build-error.test.ts) on the first render only. Next.js' export
// retries a timed-out page (export/worker.ts exportPageWithRetry), so the
// second attempt prerenders it.
let renders = 0;

export default function Index() {
  renders += 1;
  const delay = renders === 1 ? 3_000 : 0;
  after(() => new Promise<void>((resolve) => setTimeout(resolve, delay)));
  return <div>Static page with after() that is slow once</div>;
}
