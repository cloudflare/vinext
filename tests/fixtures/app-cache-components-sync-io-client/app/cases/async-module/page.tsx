import { Suspense } from "react";

import { Ready } from "./client";

// A Client Component whose module evaluates asynchronously is loaded before
// the client prerender ends, not left to the browser.
export default function Page() {
  return (
    <Suspense fallback={<span id="async-module-loading">Loading...</span>}>
      <Ready />
    </Suspense>
  );
}
