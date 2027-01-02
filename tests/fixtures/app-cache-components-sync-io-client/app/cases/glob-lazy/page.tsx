import { Suspense } from "react";

import { GlobLazy } from "./client";

// A module loaded through an import.meta.glob() loader is waited for too.
export default function Page() {
  return (
    <Suspense fallback={<span id="glob-loading">Loading...</span>}>
      <GlobLazy />
    </Suspense>
  );
}
