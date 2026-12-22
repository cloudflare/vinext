// Next.js renders `new URL(asset, import.meta.url)` in a page as the client
// static media URL, also on the edge runtime (canary's test/e2e/url), never as
// an edge asset: the edge asset rewrite leaves pages alone.
export const config = { runtime: "edge" };

export default function PagesEdgePage() {
  let protocol = "unresolved";
  try {
    protocol = new URL("../src/text-file.txt", import.meta.url).protocol;
  } catch {}
  return <p id="page-asset" data-protocol={protocol} />;
}
