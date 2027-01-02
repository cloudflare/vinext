// The App Router counterpart of pages-router/pages/dual-exports.tsx: a CommonJS
// dependency require()s a package whose exports map has distinct `import` and
// `require` targets, so Node (and next dev) selects the `require` target.
import addon from "dual-exports-wrapper";

export const dynamic = "force-dynamic";

export default function Page() {
  const props = { loadedFromPackage: addon.LOADED_FROM_PACKAGE };
  return <p id="props">{JSON.stringify(props)}</p>;
}
