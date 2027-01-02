import { Suspense } from "react";

import { AfterIO } from "./client";

// A Client Component waiting on `io()` never finishes in the client prerender,
// which ends it in the next task, so the browser renders it.
export default function Page() {
  return (
    <>
      <Suspense fallback={<span id="io-loading">Loading...</span>}>
        <AfterIO />
      </Suspense>
      <div id="page">static page</div>
    </>
  );
}
