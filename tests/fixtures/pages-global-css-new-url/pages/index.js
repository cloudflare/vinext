const stylesheetUrl = new URL("../styles/global.css", import.meta.url);
// A URL asset, not an import: Vite records it in the module graph, but the
// page never runs it or the global CSS it imports.
const scriptUrl = new URL("../lib/asset.js", import.meta.url);

export default function Home() {
  return (
    <>
      <a href={stylesheetUrl.href}>Stylesheet</a>
      <a href={scriptUrl.href}>Script</a>
    </>
  );
}
