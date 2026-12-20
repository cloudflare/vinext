export default async function PanelPage() {
  const asset = await fetch(new URL("../../../../src/text-file.txt", import.meta.url));
  return <p id="slot-asset">{await asset.text()}</p>;
}
