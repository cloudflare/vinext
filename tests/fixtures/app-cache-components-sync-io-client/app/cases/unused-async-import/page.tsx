import { Suspense } from "react";

import { Importer } from "./importer";

// Never true, but not foldable at build time, so the import stays.
const showImporter =
  (globalThis as { __vinextShowImporter?: boolean }).__vinextShowImporter === true;

async function getLabel() {
  "use cache";
  await new Promise((resolve) => setTimeout(resolve, 100));
  return "late label";
}

// Ends the payload after the unused module below has started its import.
async function Late() {
  return <div id="late">{await getLabel()}</div>;
}

// A Client Component the route imports but this render doesn't name isn't
// waited for, nor are the imports its module starts.
export default function Page() {
  return (
    <>
      {showImporter ? <Importer /> : null}
      <Suspense fallback={<span id="late-loading">Loading...</span>}>
        <Late />
      </Suspense>
      <div id="page">static page</div>
    </>
  );
}
