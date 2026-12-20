export default async function InheritedEdgePage() {
  const asset = await fetch(new URL("../../src/text-file.txt", import.meta.url));
  return <p id="asset">{await asset.text()}</p>;
}
