// A fetch with no cache config that the page never awaits. Next.js leaves it
// hanging in the prerender, which still completes, so the page stays static.
export default function UnawaitedFetchPage() {
  void fetch("data:text/plain,unawaited-value");
  return <h1>Unawaited fetch</h1>;
}
