import { Suspense } from "react";

import { SlowLazy } from "./client";

// A next/dynamic() module that takes a while to evaluate is waited for before
// the client prerender ends, not left to the browser.
export default function Page() {
  return (
    <Suspense fallback={<span id="slow-lazy-loading">Loading...</span>}>
      <SlowLazy />
    </Suspense>
  );
}
