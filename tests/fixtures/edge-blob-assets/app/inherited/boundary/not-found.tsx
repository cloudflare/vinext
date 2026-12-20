// A boundary in a segment with no layout of its own: it catches the
// `notFound()` of the layout below, under the edge layout above.
export default async function BoundaryNotFound() {
  const asset = await fetch(new URL("../../../src/text-file.txt", import.meta.url));
  return <p id="segment-not-found-asset">{await asset.text()}</p>;
}
