import { after } from "next/server";

// Like /page-slow-then-unavailable, without an explicit config, so the build
// renders it speculatively. vinext skips a speculative page whose render
// fails, but once the page timed out, its later failures are failed attempts
// like any other page's, and the last one fails the build, as Next.js' export
// fails a page whose last attempt fails (export/worker.ts exportPageWithRetry).
let renders = 0;

async function Unavailable(): Promise<never> {
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  throw new Error("/speculative-page-slow-then-unavailable is unavailable");
}

export default function Index() {
  renders += 1;
  if (renders === 1) {
    after(() => new Promise<void>((resolve) => setTimeout(resolve, 3_000)));
    return <div>Speculative page with after() that is slow, then unavailable</div>;
  }
  return <Unavailable />;
}
