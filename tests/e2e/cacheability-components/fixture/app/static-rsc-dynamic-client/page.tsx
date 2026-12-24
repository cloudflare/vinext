import { Suspense } from "react";

import { Time } from "./client";

// Ported from Next.js: test/e2e/app-dir/cache-components/app/cases/static-rsc-dynamic-client
export default function Page() {
  return (
    <>
      <p>
        This page is static in RSC but dynamic in the client. It should serve a static fallback that
        updates in the browser.
      </p>
      <Suspense fallback={<span id="time-loading">Loading...</span>}>
        <Time />
      </Suspense>
      <div id="page">static page</div>
    </>
  );
}
