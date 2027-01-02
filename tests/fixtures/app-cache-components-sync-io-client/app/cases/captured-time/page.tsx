import { Suspense } from "react";

import { Time } from "./client";

export default function Page() {
  return (
    <>
      <Suspense fallback={<span id="time-loading">Loading...</span>}>
        <Time />
      </Suspense>
      <div id="page">static page</div>
    </>
  );
}
