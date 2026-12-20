// The root not-found is Next.js's `/_not-found/page` entry, which this
// runtime puts on the edge.
export const runtime = "edge";

export default async function NotFound() {
  const asset = await fetch(new URL("../src/text-file.txt", import.meta.url));
  return <p id="not-found-asset">{await asset.text()}</p>;
}
