// Fetches with no cache config that the page never waits on: one it ignores,
// and one with only a detached catch handler. Next.js leaves them hanging in
// the prerender, which still completes, so the page stays static.
export default function UnawaitedFetchPage() {
  void fetch("data:text/plain,unawaited-value");
  void fetch("data:text/plain,detached-catch-value").catch(() => {});
  return <h1>Unawaited fetch</h1>;
}
