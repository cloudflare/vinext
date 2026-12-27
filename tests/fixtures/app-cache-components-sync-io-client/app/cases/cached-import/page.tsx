import { Suspense } from "react";

import { CachedImport } from "./client";

// An import a Client Component's module starts as it loads, which the render
// then waits on, is waited for.
export default function Page() {
  return (
    <Suspense fallback={<span id="cached-import-loading">Loading...</span>}>
      <CachedImport />
    </Suspense>
  );
}
