import { Suspense } from "react";

import { LoadedAt } from "./client";

// A time read at the top level of a Client Component's module, once the module
// has evaluated asynchronously, runs as the module loads, not in the render,
// so it doesn't abort the client prerender.
export default function Page() {
  return (
    <Suspense fallback={<span id="loaded-at-loading">Loading...</span>}>
      <LoadedAt />
    </Suspense>
  );
}
