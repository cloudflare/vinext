import { Importer } from "./importer";

// Never true, but not foldable at build time, so the import stays.
const showImporter =
  (globalThis as { __vinextShowImporter?: boolean }).__vinextShowImporter === true;

// A Client Component the route imports but this render doesn't name isn't
// waited for, nor are the imports its module starts.
export default function Page() {
  return (
    <>
      {showImporter ? <Importer /> : null}
      <div id="page">static page</div>
    </>
  );
}
