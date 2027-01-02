import { Suspense } from "react";

import { BoundLazy } from "./client";

// A next/dynamic() whose loader is declared apart from the call still has its
// slow module waited for.
export default function Page() {
  return (
    <Suspense fallback={<span id="bound-slow-loading">Loading...</span>}>
      <BoundLazy />
    </Suspense>
  );
}
