import { Suspense } from "react";

import { LazyAfterIO } from "./client";

// A next/dynamic() loader waiting on `io()` never loads in the client
// prerender. Only its import is waited for, so the prerender still ends in the
// next task and the browser renders it.
export default function Page() {
  return (
    <>
      <Suspense fallback={<span id="lazy-io-loading">Loading...</span>}>
        <LazyAfterIO />
      </Suspense>
      <div id="page">static page</div>
    </>
  );
}
